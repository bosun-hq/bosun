// The iPhone account flow (Mobile-Account-Flow, with the states of Desktop-Onboarding and Desktop-Join-Approval the phone board does
// not draw) at 390x844, on the fake enrollment adapters of testing/MobileAccountApp.tsx. Headless: `nsh test MobileAccountFlow.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { touchTargets, undersized } from "./testing/touch";

const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const introKey = "bosun.mobile.onboarding.v1";
const returning = { [introKey]: "done" };
const start = (mode: string, params: Record<string, string> = {}): Promise<App> =>
  open("./testing/MobileAccountApp.tsx", { ...phone, clock: {}, storage: returning, host: { params: { mode, ...params } } });
const text = (app: App) => app.texts().join("\n");
const CODE = ["7KQ2", "M9XD", "3HF8", "R5WB", "0NTY", "C6VE", "G4ZJ", "2PSA"];

/** Signs in by email: the address, the sixth digit of the code. */
async function signIn(app: App, email = "user@example.test") {
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", email);
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  await app.type("id:enrollment-otp", "123456");
}
async function toRecovery(app: App) {
  await signIn(app);
  await app.waitFor("id:recovery-code");
}
async function toShell(app: App) {
  await toRecovery(app);
  await app.press("id:recovery-saved-checkbox");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:recovery-group-3");
  expect(app.shows("id:enrollment-replace-data")).toBe(true);
  await app.type("id:recovery-group-3", "3hf8");
  await app.type("id:recovery-group-6", "c6ve");
  await app.press("id:enrollment-confirm-secret");
  await app.waitFor("id:mobile-shell");
}
const noSmall = async (app: App) => expect(undersized(await touchTargets(app))).toEqual([]);

test("clean email enrollment reaches mobile home without a recovery challenge", async () => {
  const app = await start("first");
  await signIn(app);
  await app.waitFor("id:mobile-shell");
  expect(text(app)).toContain("auto");
  expect(app.shows("id:recovery-code")).toBe(false);
  expect(app.shows("id:enrollment-confirm-secret")).toBe(false);
  for (const group of CODE) expect(text(app)).not.toContain(group);
  app.dispose();
});

// ---- Device-local first run ----

const launch = (mode = "first", storage: Record<string, string> = {}) =>
  open("./testing/MobileAccountApp.tsx", { ...phone, clock: {}, storage, host: { params: { mode, methods: "1" } } });

test("first launch previews all four scenes, supports back, then uses the real email and recovery flow", async () => {
  const app = await launch("first-replace");
  await app.waitFor("id:mobile-onboarding");
  for (const step of [0, 1, 2, 3]) {
    await app.waitFor(`id:intro-step:${step}`);
    expect(app.shows("id:account-signin")).toBe(false);
    expect(app.shows("id:enrollment-email")).toBe(false);
    expect(app.shows("id:mobile-shell")).toBe(false);
    expect(app.storage()[introKey]).toBeUndefined();
    if (step === 1) {
      const targets = await touchTargets(app);
      for (const id of ["intro-skip", "intro-next", "intro-back"]) expect(targets[id]).toBeDefined();
      expect(undersized(targets)).toEqual([]);
      await app.press("id:intro-back");
      await app.waitFor("id:intro-step:0");
      await app.press("id:intro-next");
      await app.waitFor("id:intro-step:1");
    }
    await app.press("id:intro-next");
  }
  await app.waitFor("id:account-signin");
  expect(app.shows("id:mobile-onboarding")).toBe(false);
  expect(app.shows("id:enrollment-github")).toBe(true);
  expect(app.shows("id:enrollment-passkey")).toBe(true);
  expect(app.shows("id:relay-change")).toBe(true);
  expect(app.storage()[introKey]).toBe("done");
  expect(app.texts().join(" ")).not.toContain("code:user@example.test");
  await toShell(app);
  expect(app.shows("id:mobile-onboarding")).toBe(false);
});

test("horizontal swipes move one stop at a time while short and vertical drags stay put", async () => {
  const app = await launch();
  await app.waitFor("id:intro-step:0");
  await app.drag("id:intro-scene", { x: -130 });
  await app.waitFor("id:intro-step:1");
  // Let each gesture settle on the manual clock before checking the selected stop.
  await app.wait(800);
  for (const by of [{ x: -20 }, { x: -60, y: 130 }]) {
    await app.drag("id:intro-scene", by);
    await app.wait(800);
    expect(app.shows("id:intro-step:1")).toBe(true);
  }
  await app.drag("id:intro-scene", { x: 130 });
  await app.waitFor("id:intro-step:0");
  expect(app.storage()[introKey]).toBeUndefined();
});

test("with reduced motion, returning from sign-in restores the skipped stop and keeps the email draft", async () => {
  const app = await open("./testing/MobileAccountApp.tsx", {
    ...phone, clock: {}, reducedMotion: true, host: { params: { mode: "first" } },
  });
  await app.waitFor("id:intro-step:0");
  await app.press("id:intro-next");
  await app.waitFor("id:intro-step:1");
  await app.press("id:intro-skip");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "draft@example.test");
  await app.press("id:intro-back");
  await app.waitFor("id:intro-step:1");
  expect(app.shows("id:account-signin")).toBe(false);
  await app.press("id:intro-skip");
  await app.waitFor("id:enrollment-email");
  expect(app.value("id:enrollment-email")).toBe("draft@example.test");
  expect(app.enabled("id:enrollment-submit-sign-in")).toBe(true);
  expect(text(app)).not.toContain("code:draft@example.test");
});

test("leaving early keeps first run pending, skipping remembers it across launches and email changes", async () => {
  const interrupted = await launch();
  await interrupted.waitFor("id:intro-step:0");
  await interrupted.press("id:intro-next");
  await interrupted.waitFor("id:intro-step:1");
  const saved = interrupted.storage();
  interrupted.dispose();
  const app = await launch("first", saved);
  await app.waitFor("id:intro-step:0");
  await app.press("id:intro-skip");
  await app.waitFor("id:enrollment-email");
  expect(app.storage()[introKey]).toBe("done");
  await app.type("id:enrollment-email", "user@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-back-email");
  await app.press("id:enrollment-back-email");
  await app.waitFor("id:enrollment-email");
  expect(app.value("id:enrollment-email")).toBe("user@example.test");
  const reopened = await launch("first", app.storage());
  await reopened.waitFor("id:enrollment-email");
  expect(reopened.shows("id:mobile-onboarding")).toBe(false);
  expect(reopened.value("id:enrollment-email")).toBe("");
});

test("a compact Android phone can skip in dark mode and use a provider without email", async () => {
  const app = await open("./testing/MobileAccountApp.tsx", {
    ...phone, platform: "android", width: 320, height: 568, colorScheme: "dark", clock: {}, host: { params: { mode: "welcome" } },
  });
  await app.waitFor("id:intro-step:0");
  await noSmall(app);
  await app.press("id:intro-next");
  await app.waitFor("id:intro-step:1");
  await app.press("id:intro-skip");
  await app.waitFor("id:enrollment-sign-in");
  expect(app.shows("id:enrollment-email")).toBe(false);
  await app.press("id:enrollment-sign-in");
  await app.waitFor("id:recovery-code");
});

test("resume, cached history and local recovery have priority over first run", async () => {
  for (const [mode, destination] of [["splash", "enrollment-splash"], ["cached", "fixture-cached"], ["unreadable", "enrollment-discard-local"]] as const) {
    const app = await launch(mode);
    await app.waitFor(`id:${destination}`);
    expect(app.shows("id:mobile-onboarding")).toBe(false);
    if (mode === "cached") expect(app.storage()[introKey]).toBe("done");
    if (mode === "unreadable") {
      await app.press("id:enrollment-discard-local");
      await app.waitFor("id:enrollment-email");
      expect(text(app)).toContain("discard");
    }
    app.dispose();
  }
});

test("an existing installation resumes and signs out directly to sign-in without a first-run marker", async () => {
  const app = await launch("signed-in");
  await toSettings(app);
  expect(app.storage()[introKey]).toBe("done");
  await app.press("id:account-row");
  await app.waitFor("id:account-signout");
  await app.press("id:account-signout");
  await app.waitFor("id:signout-sheet:confirm");
  await app.press("id:signout-sheet:confirm");
  await app.waitFor("id:enrollment-email");
  expect(text(app)).toContain("signout");
  expect(app.shows("id:mobile-onboarding")).toBe(false);
});

test("standalone verification keeps all six code boxes inside the page at 320 and 390 points", async () => {
  for (const width of [320, 390]) {
    const app = await open("./testing/MobileAccountApp.tsx", {
      ...phone, width, clock: {}, storage: returning, host: { params: { mode: "first-replace", measureCode: "1" } },
    });
    await app.waitFor("id:enrollment-email");
    await app.type("id:enrollment-email", "tester@example.test");
    await app.press("id:enrollment-submit-sign-in");
    await app.waitFor("id:enrollment-otp");
    await app.press("id:probe-code-digits");
    await app.waitUntil(() => app.texts().some((line) => line.startsWith("code-frame:{")));
    const line = app.texts().find((line) => line.startsWith("code-frame:{"))!;
    const digits = JSON.parse(line.slice("code-frame:".length)) as { x: number; width: number; height: number };
    expect(digits.x).toBeGreaterThanOrEqual(19.5);
    expect(digits.x + digits.width).toBeLessThanOrEqual(width - 19.5);
    expect(digits.width).toBeGreaterThanOrEqual(width - 41);
    expect(digits.height).toBeGreaterThanOrEqual(44);
    await app.type("id:enrollment-otp", "123456");
    await app.waitFor("id:recovery-code");
  }
});

// ---- 1 登录 ----

test("登录 shows the logo, the title, the email field, the one main action and the privacy line", async () => {
  const app = await start("first");
  await app.waitFor("id:enrollment-email");
  for (const line of ["登录 Bosun", "登录或注册，跨设备同步你的工作区", "邮箱地址", "继续", "新邮箱将自动创建账号并开启云端加密同步"]) {
    expect(text(app)).toContain(line);
  }
  expect(app.shows("label:Bosun")).toBe(true);
  // The adapter has no GitHub or passkey sign-in, so neither button (nor the divider that leads to them) is drawn.
  for (const absent of ["id:enrollment-github", "id:enrollment-passkey", "text:使用 GitHub 登录", "text:或使用邮箱"]) expect(app.shows(absent)).toBe(false);
});

test("the email gates 发送验证码, and the keyboard's return key submits it", async () => {
  const app = await start("first");
  await app.waitFor("id:enrollment-email");
  expect(app.enabled("id:enrollment-submit-sign-in")).toBe(false);
  await app.type("id:enrollment-email", "not-an-email");
  expect(app.enabled("id:enrollment-submit-sign-in")).toBe(false);
  await app.clear("id:enrollment-email");
  await app.type("id:enrollment-email", " user@example.test ");
  expect(app.enabled("id:enrollment-submit-sign-in")).toBe(true);
  await app.submit("id:enrollment-email");
  await app.waitFor("id:enrollment-otp");
  expect(text(app)).toContain("code:user@example.test");
  expect(text(app)).toContain("user@example.test");
  expect(app.shows("id:enrollment-verify-otp")).toBe(true);
});

test("a host this build may not contact says so, on every attempt, and stays on the page", async () => {
  const app = await start("first");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "fail@example.test");
  for (let attempt = 0; attempt < 2; attempt++) {
    await app.press("id:enrollment-submit-sign-in");
    await app.waitFor("id:enrollment-error");
    expect(text(app)).toContain("当前版本无法连接账号服务。请更新 Bosun 后重试。");
    expect(text(app)).not.toContain("操作未完成");
    expect(app.shows("id:enrollment-email")).toBe(true);
  }
});

test("each cause of a failed code request is named: unreachable, throttled with the server's wait, unknown", async () => {
  const cases = [
    ["offline@example.test", "无法连接账号服务。请检查网络后重试。"],
    ["limit@example.test", "尝试次数过多。请 30 秒后再试。"],
    ["unknown@example.test", "操作未完成，请重试。"],
  ] as const;
  for (const [email, message] of cases) {
    const app = await start("first");
    await app.waitFor("id:enrollment-email");
    await app.type("id:enrollment-email", email);
    await app.press("id:enrollment-submit-sign-in");
    await app.waitFor("id:enrollment-error");
    expect(text(app)).toContain(message);
  }
});

test("GitHub and passkey sign-in are drawn only when the adapter has them, and each does what it says", async () => {
  const app = await start("first", { methods: "1" });
  await app.waitFor("id:enrollment-github");
  expect(app.shows("text:或使用邮箱")).toBe(true);
  await app.press("id:enrollment-github");
  expect(text(app)).not.toContain("passkey,");
  await app.press("id:enrollment-passkey");
  expect(text(app)).toContain("github,passkey");
  await noSmall(app);
});

test("a device without email sign-in offers the single 登录 button", async () => {
  const app = await start("welcome");
  await app.waitFor("id:enrollment-sign-in");
  expect(app.shows("id:enrollment-email")).toBe(false);
  await app.press("id:enrollment-sign-in");
  await app.waitFor("id:recovery-code");
});

test("the empty relay sheet shows its field and both buttons (a blank panel over the keyboard is a bug)", async () => {
  const app = await start("first");
  await app.waitFor("id:relay-change");
  await app.press("id:relay-change");
  await app.waitFor("id:relay-input");
  // The sheet has settled: nothing but typing makes the content appear.
  await app.wait(800);
  expect(app.shows("id:relay-input")).toBe(true);
  expect(app.shows("id:relay-cancel")).toBe(true);
  expect(app.shows("id:relay-confirm")).toBe(true);
});

test("the server line names the relay and 更改 asks for another address; a failure keeps the sheet and the old server", async () => {
  const app = await start("first");
  await app.waitFor("id:relay-change");
  expect(app.shows("id:relay-host")).toBe(true);
  expect(text(app)).toContain("relay.example.test");
  await app.press("id:relay-change");
  await app.waitFor("id:relay-input");
  expect(app.enabled("id:relay-confirm")).toBe(false);
  await app.type("id:relay-input", "bad");
  await app.press("id:relay-confirm");
  await app.waitFor("id:relay-error");
  expect(text(app)).toContain("更改未完成，请重试。");
  await app.clear("id:relay-input");
  await app.type("id:relay-input", "relay.example.com");
  expect(app.shows("id:relay-error")).toBe(false);
  await app.press("id:relay-confirm");
  await app.waitFor("id:relay-sheet", { state: "gone" });
  expect(text(app)).toContain("relay:relay.example.com");
  await app.press("id:relay-change");
  await app.waitFor("id:relay-cancel");
  await app.press("id:relay-cancel");
  await app.waitFor("id:relay-sheet", { state: "gone" });
});

test("an entry without a relay choice draws no server line", async () => {
  const app = await start("first", { relay: "0" });
  await app.waitFor("id:enrollment-email");
  expect(app.shows("id:relay-change")).toBe(false);
  expect(text(app)).not.toContain("服务器");
});

test("the sign-in page keeps every control at 44pt and renders in dark mode", async () => {
  const app = await start("first");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "user@example.test");
  await noSmall(app);
  await app.setColorScheme("dark");
  expect(app.shows("id:account-signin")).toBe(true);
  expect(app.shows("id:enrollment-submit-sign-in")).toBe(true);
});

test("the launch shows only the logo until the saved account is read", async () => {
  const app = await start("splash");
  await app.waitFor("id:enrollment-splash");
  expect(app.shows("id:enrollment-email")).toBe(false);
});

// ---- the six-digit code ----

test("the sixth digit submits; a wrong code is reported and stays typed, and a corrected one signs in", async () => {
  const app = await start("first-replace");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "user@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  expect(app.shows("id:recovery-code")).toBe(false);
  await app.type("id:enrollment-otp", "000000");
  await app.waitFor("id:enrollment-error");
  expect(app.shows("id:recovery-code")).toBe(false);
  // The digits live in the flow (#302): a wrong code stays typed, the corrected one is pasted over it.
  expect(app.value("id:enrollment-otp") ?? "").toBe("000000");
  await app.paste("id:enrollment-otp", { text: "123456" });
  await app.waitFor("id:recovery-code");
});

test("resend waits out its countdown, and 换个邮箱 returns to the address", async () => {
  const app = await start("first");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "user@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  expect(app.enabled("id:enrollment-resend")).toBe(false);
  expect(text(app)).toMatch(/\(4\ds\)/);
  await app.clock!.runFor(46_000);
  expect(app.enabled("id:enrollment-resend")).toBe(true);
  await app.press("id:enrollment-resend");
  await app.waitFor("text:/\\(4\\ds\\)/");
  await noSmall(app);
  await app.press("id:enrollment-change-email");
  await app.waitFor("id:enrollment-email");
  expect(app.value("id:enrollment-email")).toBe("user@example.test");
  await app.clear("id:enrollment-email");
  await app.type("id:enrollment-email", "other@example.com");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  expect(text(app)).toContain("code:other@example.com");
  expect(text(app)).toContain("other@example.com");
  await app.press("id:enrollment-back-email");
  await app.waitFor("id:enrollment-email");
  expect(app.value("id:enrollment-email")).toBe("other@example.com");
});

// ---- 2 恢复码 ----

test("恢复码 shows the eight groups with their numbers, the two ways to keep it, the warning, and 继续 behind the checkbox", async () => {
  const app = await start("first-replace");
  await toRecovery(app);
  expect(text(app)).toContain("保存你的恢复码");
  expect(text(app)).toContain("只会显示这一次。用于在所有设备都不可用时找回账号。");
  CODE.forEach((group, index) => {
    expect(app.shows(`id:recovery-group:${index + 1}`)).toBe(true);
    expect(app.shows(`text:${group}`)).toBe(true);
  });
  expect(text(app)).toContain("这是找回账号的唯一方式。");
  expect(app.shows("id:recovery-copy")).toBe(true);
  // Without a share sheet (the capability, or a platform without one) there is no password-manager button, and no dead one.
  expect(app.shows("id:recovery-share")).toBe(false);
  expect(app.enabled("id:enrollment-saved")).toBe(false);
  expect(app.shows("id:recovery-group-3")).toBe(false);
  await app.press("id:recovery-saved-checkbox");
  expect(app.enabled("id:enrollment-saved")).toBe(true);
  await app.press("id:recovery-saved-checkbox");
  expect(app.enabled("id:enrollment-saved")).toBe(false);
  await noSmall(app);
});

test("复制 puts the code on the clipboard and says so on the button; 存到密码管理器 hands it to the share sheet", async () => {
  const app = await start("first-replace");
  await app.onShare({ action: "shared" });
  await toRecovery(app);
  await app.waitFor("id:recovery-share");
  await app.press("id:recovery-copy");
  await app.waitFor("text:已复制");
  expect(app.clipboard()).toBe(CODE.join("-"));
  expect(app.shows("id:recovery-export-status")).toBe(false);
  await app.press("id:recovery-share");
  await app.waitUntil(() => app.shares().length === 1);
  expect(app.shares()[0]!.text).toBe(CODE.join("-"));
  await app.clock!.runFor(2_100);
  expect(app.shows("text:已复制")).toBe(false);
});

test("the code is in no accessibility label and in no text once the account exists", async () => {
  const app = await start("first-replace");
  await toRecovery(app);
  for (const group of CODE) expect(app.shows(`label:/${group}/`)).toBe(false);
  await app.press("id:recovery-saved-checkbox");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:recovery-group-3");
  // The confirmation asks two groups back and shows none.
  expect(app.shows("id:recovery-code")).toBe(false);
  for (const group of CODE) expect(text(app)).not.toContain(group);
  // 返回查看 goes back to the code, still unsaved-checked on the flow.
  await app.press("id:recovery-review");
  await app.waitFor("id:recovery-code");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:recovery-group-3");
  await app.type("id:recovery-group-3", "0000");
  await app.type("id:recovery-group-6", "c6v");
  await app.press("id:enrollment-confirm-secret");
  await app.waitFor("id:enrollment-error");
  expect(text(app)).toContain("这组字符不匹配");
  // A wrong group is reported in place and nothing is cleared.
  expect(app.value("id:recovery-group-3")).toBe("0000");
  await app.clear("id:recovery-group-3");
  await app.type("id:recovery-group-3", "3hf8");
  await app.clear("id:recovery-group-6");
  await app.type("id:recovery-group-6", "c6ve");
  expect(app.shows("id:enrollment-error")).toBe(false);
  await app.press("id:enrollment-confirm-secret");
  await app.waitFor("id:mobile-shell");
  for (const group of CODE) expect(text(app)).not.toContain(group);
  expect(app.shows("id:recovery-group-3")).toBe(false);
});

test("the confirmation keeps its controls at 44pt and the code pages render in dark mode", async () => {
  const app = await start("first-replace");
  await toRecovery(app);
  await app.setColorScheme("dark");
  expect(app.shows("id:recovery-code")).toBe(true);
  await app.press("id:recovery-saved-checkbox");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:recovery-group-3");
  await noSmall(app);
  await app.setColorScheme("light");
  expect(app.shows("id:account-confirm")).toBe(true);
});

// ---- joining an account that has devices ----

async function toChoice(app: App) {
  await signIn(app);
  await app.waitFor("id:account-join");
}

test("an account with devices offers the trusted device first, and the digits both devices show are compared here", async () => {
  const app = await start("existing");
  await toChoice(app);
  expect(text(app)).toContain("使用在线的可信设备批准这次登录，或使用你的恢复码。");
  expect(text(app)).toContain("在已有设备上批准（推荐）");
  expect(text(app)).toContain("如果所有可信设备都丢失且没有恢复码，任何人都无法恢复你的数据。");
  await noSmall(app);
  await app.press("id:enrollment-request-approval");
  await app.waitFor("id:enrollment-sas");
  expect(text(app)).toContain("482 913");
  expect(text(app)).toMatch(/请求将在 [45]:\d\d 后过期/);
  await app.press("id:enrollment-sas-match");
  await app.waitFor("id:mobile-shell");
});

test("every control of the joining pages is 44pt or more", async () => {
  const choice = await start("existing");
  await toChoice(choice);
  await noSmall(choice);
  const compare = await start("existing");
  await toChoice(compare);
  await compare.press("id:enrollment-request-approval");
  await compare.waitFor("id:enrollment-sas");
  await noSmall(compare);
  const recovery = await start("offline");
  await toChoice(recovery);
  await recovery.press("id:enrollment-open-recovery");
  await recovery.waitFor("id:recovery-input");
  await recovery.type("id:recovery-input", "x");
  await noSmall(recovery);
});

test("different digits end the request with the mismatch message, back at the choice", async () => {
  const app = await start("existing");
  await toChoice(app);
  await app.press("id:enrollment-request-approval");
  await app.waitFor("id:enrollment-sas-mismatch");
  await app.press("id:enrollment-sas-mismatch");
  await app.waitFor("id:enrollment-error");
  expect(text(app)).toContain("验证码不一致，加入请求已结束。");
  expect(app.shows("id:account-join")).toBe(true);
});

test("an expired request returns to the choice and says so", async () => {
  const app = await start("existing");
  await toChoice(app);
  await app.press("id:enrollment-request-approval");
  await app.waitFor("id:enrollment-sas");
  await app.clock!.runFor(5 * 60_000 + 1_000);
  await app.waitFor("id:enrollment-error");
  expect(text(app)).toContain("这次请求已过期，请发起新请求。");
  expect(app.shows("id:account-join")).toBe(true);
});

test("a trusted device that went away is reported, and the recovery code leads when none is online", async () => {
  const gone = await start("sponsor-gone");
  await toChoice(gone);
  await gone.press("id:enrollment-request-approval");
  await gone.waitFor("id:enrollment-error");
  expect(text(gone)).toContain("当前没有在线的可信设备，可以通过邮箱验证重置云端同步。");
  const offline = await start("offline");
  await toChoice(offline);
  expect(text(offline)).toContain("当前没有在线的可信设备。你可以使用恢复码加入。");
  expect(text(offline)).toContain("重新查找可信设备");
  expect(text(offline)).not.toContain("在已有设备上批准（推荐）");
});

test("the recovery code is typed masked, can be shown, stays typed after a wrong one is reported, and is not left on screen", async () => {
  const app = await start("offline");
  await toChoice(app);
  await app.press("id:enrollment-open-recovery");
  await app.waitFor("id:recovery-input");
  expect(app.enabled("id:enrollment-confirm-secret")).toBe(false);
  await app.type("id:recovery-input", "WRONG-CODE");
  await app.press("id:enrollment-confirm-secret");
  await app.waitFor("id:enrollment-error");
  expect(text(app)).toContain("无法使用此恢复码恢复当前账号。");
  // Kept by the flow (#302): 恢复账号 is still enabled, and the code is corrected instead of typed again.
  expect(app.enabled("id:enrollment-confirm-secret")).toBe(true);
  await app.clear("id:recovery-input");
  await app.type("id:recovery-input", "MY-RECOVERY-CODE");
  await app.press("id:recovery-input-toggle");
  await app.submit("id:recovery-input");
  await app.waitFor("id:mobile-shell");
  expect(text(app)).not.toContain("MY-RECOVERY-CODE");
});

test("waiting for a trusted device can be cancelled", async () => {
  const app = await start("existing");
  await toChoice(app);
  await app.press("id:enrollment-request-approval");
  await app.waitFor("id:enrollment-sas");
  await app.press("id:enrollment-cancel-approval");
  await app.waitFor("id:account-join");
  await app.press("id:enrollment-back");
  await app.waitFor("id:enrollment-email");
});

// ---- 3 批准新设备 ----

async function toSettings(app: App) {
  await app.waitFor("id:mobile-shell");
  await app.press("id:tab:settings");
  await app.waitFor("id:settings-screen");
}
const request = async (app: App, notice = "id:fixture-notice") => {
  await app.press(notice);
  await app.waitFor("id:approve-sas");
};

test("a pairing request opens the sheet over Settings with the new device's digits, and nothing else is approved by opening it", async () => {
  const app = await start("verified");
  await toSettings(app);
  await request(app);
  expect(app.shows("id:settings-screen")).toBe(true);
  expect(text(app)).toContain("新设备请求加入");
  expect(text(app)).toContain("请确认新设备上显示的数字一致");
  expect(text(app)).toContain("482 913");
  expect(text(app)).toMatch(/请求将在 [45]:\d\d 后过期/);
  expect(text(app)).toContain("数字不一致？拒绝并检查网络环境");
  expect(app.shows("id:approve-reject")).toBe(true);
  expect(app.shows("id:approve-confirm")).toBe(true);
  // The Face ID row is not drawn: there is no biometric check to put behind it.
  expect(text(app)).not.toContain("面容 ID");
  expect(text(app)).not.toContain("approved:");
  await noSmall(app);
});

test("批准 compares first, then shows who is asking, and only the second press signs the approval", async () => {
  const app = await start("verified");
  await toSettings(app);
  await request(app);
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:approve-confirm");
  await app.waitFor("id:approve-subtitle");
  expect(text(app)).toContain("MacBook Pro · macOS 16.1");
  expect(text(app)).toContain("批准后，这台设备可以访问此账号的会话密钥。");
  expect(text(app)).toContain("sas:matched");
  expect(text(app)).not.toContain("approved:");
  await noSmall(app);
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:approve-confirm");
  await app.waitFor("id:approve-sheet", { state: "gone" });
  expect(text(app)).toContain("approved:MacBook Pro");
  expect(app.shows("id:settings-screen")).toBe(true);
});

test("拒绝 at the digits ends the request without approving anything", async () => {
  const app = await start("verified");
  await toSettings(app);
  await request(app);
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:approve-reject");
  await app.waitFor("id:approve-sheet", { state: "gone" });
  expect(text(app)).toContain("sas:rejected");
  expect(text(app)).not.toContain("approved:");
});

test("拒绝 after the comparison declines the device", async () => {
  const app = await start("verified");
  await toSettings(app);
  await request(app);
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:approve-confirm");
  await app.waitFor("id:approve-subtitle");
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:approve-reject");
  await app.waitFor("id:approve-sheet", { state: "gone" });
  expect(text(app)).toContain("declined:MacBook Pro");
  expect(text(app)).not.toContain("approved:");
});

test("a machine asking to join shows its identification code and is added only on the press", async () => {
  const app = await start("verified");
  await toSettings(app);
  await request(app, "id:fixture-machine-notice");
  expect(text(app)).toContain("新机器请求加入");
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:approve-confirm");
  await app.waitFor("id:approve-id-code");
  expect(text(app)).toContain("K7Q2 · M4XD · 9PRA");
  expect(text(app)).toContain("Ubuntu 24.04 · x64");
  expect(text(app)).not.toContain("approved:");
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:approve-confirm");
  await app.waitFor("id:approve-sheet", { state: "gone" });
  expect(text(app)).toContain("approved:machine");
});

test("a request that expires while the sheet is open says so and 完成 closes it", async () => {
  const app = await start("verified");
  await toSettings(app);
  await request(app, "id:fixture-short-notice");
  await app.clock!.runFor(4_000);
  await app.waitFor("id:approve-error");
  expect(text(app)).toContain("这次请求已过期，请发起新请求。");
  expect(app.shows("id:approve-confirm")).toBe(false);
  await noSmall(app);
  await app.press("id:approve-done");
  await app.waitFor("id:approve-sheet", { state: "gone" });
  expect(app.shows("id:settings-screen")).toBe(true);
});

test("a failed handshake and a failed signature are reported, never shown as approved", async () => {
  const handshake = await start("compare-fails");
  await toSettings(handshake);
  await handshake.press("id:fixture-notice");
  await handshake.waitFor("id:approve-error");
  expect(text(handshake)).toContain("操作未完成，请重试。");
  await handshake.press("id:approve-done");
  await handshake.waitFor("id:approve-sheet", { state: "gone" });
  const signature = await start("commit-fails");
  await toSettings(signature);
  await request(signature);
  await signature.wait(1000);
  await signature.press("id:approve-confirm");
  await signature.waitFor("id:approve-subtitle");
  await signature.wait(1000);
  await signature.press("id:approve-confirm");
  await signature.waitFor("id:approve-error");
  expect(text(signature)).toContain("操作未完成，请重试。");
});

test("the approval sheet renders in dark mode", async () => {
  const app = await start("verified");
  await toSettings(app);
  await app.setColorScheme("dark");
  await request(app);
  expect(app.shows("id:approve-sheet")).toBe(true);
  await app.setColorScheme("light");
  expect(app.shows("id:approve-sas")).toBe(true);
});

test("signed out, no notice opens a sheet", async () => {
  const app = await start("first");
  await app.waitFor("id:enrollment-email");
  expect(app.shows("id:approve-sheet")).toBe(false);
});

// ---- dismissal (#302): a press on the scrim never costs progress; the typed address and code stay in the flow ----

test("the server sheet asks before a typed address is dropped", async () => {
  const app = await start("first");
  await app.waitFor("id:relay-change");
  await app.press("id:relay-change");
  await app.waitFor("id:relay-input");
  await app.type("id:relay-input", "relay.example.com");
  await app.press("id:relay-cancel");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-keep");
  await app.waitFor("id:relay-input");
  expect(app.value("id:relay-input")).toBe("relay.example.com");
  await app.press("id:relay-cancel");
  await app.press("id:discard-discard");
  await app.waitFor("id:relay-sheet", { state: "gone" });
  expect(text(app)).not.toContain("relay:relay.example.com");
});

test("a refused address stays typed on the sign-in page", async () => {
  const app = await start("first");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "fail@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-error");
  expect(app.value("id:enrollment-email")).toBe("fail@example.test");
});

test("the address typed on the sign-in page is still there after the code step, a wrong code and a resend", async () => {
  const app = await start("first");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "user@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  await app.press("id:enrollment-back-email");
  await app.waitFor("id:enrollment-email");
  expect(app.value("id:enrollment-email")).toBe("user@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  // A wrong code is an error on the code step; the resend after the cooldown goes to the same address.
  await app.type("id:enrollment-otp", "000000");
  await app.waitFor("id:enrollment-error");
  await app.clock!.runFor(46_000);
  await app.press("id:enrollment-resend");
  await app.waitFor("text:/\\(4\\ds\\)/");
  expect(text(app)).toContain("user@example.test");
  await app.press("id:enrollment-change-email");
  await app.waitFor("id:enrollment-email");
  expect(app.value("id:enrollment-email")).toBe("user@example.test");
});

test("the confirm groups typed before 返回查看 are still there when the page comes back", async () => {
  const app = await start("first-replace");
  await toRecovery(app);
  await app.press("id:recovery-saved-checkbox");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:recovery-group-3");
  await app.type("id:recovery-group-3", "3hf8");
  await app.type("id:recovery-group-6", "c6");
  await app.press("id:recovery-review");
  await app.waitFor("id:recovery-code");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:recovery-group-3");
  expect(app.value("id:recovery-group-3")).toBe("3hf8");
  expect(app.value("id:recovery-group-6")).toBe("c6");
});

test("the approval sheet's cross asks while the digits are shown, and 继续核对 keeps them", async () => {
  const app = await start("verified");
  await toSettings(app);
  await request(app);
  await app.press("id:approve-close");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-keep");
  await app.waitFor("id:approve-sas");
  await app.press("id:approve-close");
  await app.press("id:discard-discard");
  await app.waitFor("id:approve-sheet", { state: "gone" });
  expect(text(app)).not.toContain("approved:");
});
