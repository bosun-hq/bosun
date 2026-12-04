import { expect, open, test } from "nsh/test";

// 管理登录方式 through the PRODUCTION host: the real `EnrollmentDesktop` builds the settings account from the account details with
// `accountLoginMethodsPort` (the same composition the app runs); only the transport to the account service is scripted
// (testing/EnrollmentTestApp.tsx, `login-methods` modes). The real service itself is exercised by
// tests/integration/client-login-methods-wiring.test.ts.

const fixture = (mode: string) => open("./testing/EnrollmentTestApp.tsx", { platform: "macos", width: 1200, height: 900, host: { params: { mode } } });
const text = (app: Awaited<ReturnType<typeof fixture>>) => app.texts().join("\n");

async function openPage(mode: string) {
  const app = await fixture(mode);
  await app.waitFor("id:timeline");
  await app.press("id:settings");
  await app.press("id:settings-nav:account");
  // The button is drawn before anything is asked of the server: whether it can answer is found out on opening the page.
  await app.waitFor("id:settings-manage-login");
  await app.press("id:settings-manage-login");
  await app.waitFor("id:login-methods-page");
  return app;
}

test("the host draws 管理登录方式, opens the in-app page, verifies with a code and lists what the server returned", async () => {
  const app = await openPage("login-methods");
  // The server answers (401 to an unauthenticated read), so the page asks for the person's proof first.
  await app.waitFor("id:login-verify-dialog");
  expect(text(app)).toContain("验证码会发到 us***@example.test。");
  await app.press("id:login-verify-send");
  await app.waitFor("id:login-verify-otp");
  await app.type("id:login-verify-otp", "123456");
  await app.press("id:login-verify-confirm");
  await app.waitFor("id:login-email-change");
  const body = text(app);
  for (const line of ["us***@example.test", "主邮箱", "iCloud 钥匙串", "创建于 10 月 1 日", "GitHub", "关联于 9 月 12 日", "取消关联"]) expect(body).toContain(line);
  // No native passkey module: nothing offers to add one, and nothing here can leave the app for a web page.
  expect(app.shows("id:login-passkey-add")).toBe(false);
  expect(app.shows("id:login-methods-unsupported")).toBe(false);
});

test("an unreadable 401 opens verification", async () => {
  const app = await openPage("login-methods-malformed-401");
  await app.waitFor("id:login-verify-dialog");
  expect(app.shows("id:login-methods-unsupported")).toBe(false);
});

test("an authenticated snapshot confirms support while login-method changes still require verification", async () => {
  const app = await openPage("login-methods-snapshot");
  await app.waitFor("id:login-verify-dialog");
  expect(app.shows("id:login-email-change")).toBe(false);
  expect(app.shows("id:login-methods-unsupported")).toBe(false);
});

test("a probe suppresses ambient cookies and verifies the selected account", async () => {
  const app = await openPage("login-methods-ambient");
  await app.waitFor("id:login-verify-dialog");
  expect(app.shows("id:login-methods-forbidden")).toBe(false);
});

test("an ambiguous status and a broken JSON success allow the capability check to be retried", async () => {
  const app = await openPage("login-methods-retry");
  for (let attempt = 0; attempt < 2; attempt++) {
    await app.waitFor("id:login-methods-error");
    expect(app.shows("id:login-methods-unsupported")).toBe(false);
    expect(app.shows("id:login-verify-dialog")).toBe(false);
    await app.press("id:login-methods-retry");
  }
  await app.waitFor("id:login-verify-dialog");
});

for (const mode of ["login-methods-404", "login-methods-html", "login-methods-banner"]) {
  test(`${mode} gives 服务器版本不支持 in the page, with no controls and no web fallback`, async () => {
    const app = await openPage(mode);
    await app.waitFor("id:login-methods-unsupported");
    const body = text(app);
    expect(body).toContain("服务器版本不支持");
    expect(body).toContain("请让服务器管理员更新到新版本");
    for (const id of ["login-verify-dialog", "login-email-change", "login-passkey-add", "login-recovery-open", "login-methods-error"]) {
      expect(app.shows(`id:${id}`)).toBe(false);
    }
    expect(app.shows("id:login-methods-recheck")).toBe(true);
  });
}

test("a server that refuses the origin says so, apart from a server that is too old", async () => {
  const app = await openPage("login-methods-403");
  await app.waitFor("id:login-methods-forbidden");
  const body = text(app);
  expect(body).toContain("服务器拒绝了这个请求");
  expect(body).not.toContain("服务器版本不支持");
  for (const id of ["login-verify-dialog", "login-email-change", "login-recovery-open", "login-methods-unsupported"]) expect(app.shows(`id:${id}`)).toBe(false);
});
