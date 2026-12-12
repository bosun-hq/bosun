import { expect, open, test } from "nsh/test";

// 管理登录方式 in the phone's presentation: the same page over the same port, asking in bottom sheets with 44pt pills where the desktop uses
// dialogs. This suite also runs on a native simulator via nsh test LoginMethodsPhone.test.tsx --target ios --device <udid>.

async function page(mode: string) {
  return open("./testing/LoginMethodsPhoneApp.tsx", { platform: "ios", host: { params: { login: mode } } });
}
const text = (app: Awaited<ReturnType<typeof page>>) => app.texts().join("\n");
const state = (app: Awaited<ReturnType<typeof page>>) => app.texts().find(line => line.includes("probe") || line.includes("list")) ?? "";

test("the page lists the methods, repeats no title, and offers no passkey to add where the platform has none", async () => {
  const app = await page("1");
  await app.waitFor("id:login-email-change");
  const body = text(app);
  for (const line of ["邮箱", "us***@example.test", "iCloud 钥匙串", "GitHub", "取消关联", "恢复码", "重新生成…"]) expect(body).toContain(line);
  // The nav header carries the title once; the page does not draw it again.
  expect(app.texts().filter(line => line === "登录方式").length).toBe(1);
  expect(app.shows("id:login-passkey-add")).toBe(false);
});

test("a passkey's ⋯ opens a sheet of actions, and delete asks in a sheet", async () => {
  const app = await page("1");
  await app.waitFor("id:login-email-change");
  await app.press("id:login-passkey-menu:pk-icloud");
  await app.waitFor("id:login-passkey-delete:pk-icloud");
  await app.press("id:login-passkey-delete:pk-icloud");
  await app.waitFor("id:login-delete-dialog");
  expect(text(app)).toContain("删除通行密钥「iCloud 钥匙串」?");
  expect(app.shows("id:login-passkey-delete:pk-icloud")).toBe(false);
  expect(app.enabled("id:login-delete-confirm")).toBe(false);
  await app.waitUntil(() => app.enabled("id:login-delete-confirm"));
  await app.press("id:login-delete-confirm");
  await app.waitFor("id:login-delete-dialog", { state: "gone" });
  await app.waitFor("id:login-passkey:pk-1password");
  expect(app.shows("id:login-passkey:pk-icloud")).toBe(false);
});

test("the action for the last passkey explains why it cannot be removed", async () => {
  const app = await page("last");
  await app.waitFor("id:login-passkey-menu:pk-icloud");
  await app.press("id:login-passkey-menu:pk-icloud");
  await app.waitFor("id:login-passkey-delete:pk-icloud");
  await app.press("id:login-passkey-delete:pk-icloud");
  await app.waitFor("id:login-blocked-body");
  expect(text(app)).toContain("是你唯一的登录方式");
  expect(app.shows("id:login-delete-confirm")).toBe(false);
  await app.press("id:login-blocked-ok");
  await app.waitFor("id:login-blocked-dialog", { state: "gone" });
  expect(app.shows("id:login-passkey:pk-icloud")).toBe(true);
  expect(state(app)).not.toContain("remove:");
});

test("changing the email takes two steps in a sheet", async () => {
  const app = await page("1");
  await app.waitFor("id:login-email-change");
  await app.press("id:login-email-change");
  await app.waitFor("id:login-email-dialog");
  await app.type("id:login-email-input", "user@example.com");
  await app.waitUntil(() => app.enabled("id:login-email-send"));
  await app.press("id:login-email-send");
  await app.waitFor("id:login-email-otp");
  await app.type("id:login-email-otp", "123456");
  await app.press("id:login-email-confirm");
  await app.waitFor("id:login-email-dialog", { state: "gone" });
  expect(text(app)).toContain("us***@example.com");
});

test("a server without the endpoints and one that refuses the origin each say so on the phone, with a way to check again", async () => {
  const old = await page("unsupported");
  await old.waitFor("id:login-methods-unsupported");
  expect(text(old)).toContain("服务器版本不支持");
  expect(old.shows("id:login-methods-recheck")).toBe(true);
  const refused = await page("forbidden");
  await refused.waitFor("id:login-methods-forbidden");
  expect(text(refused)).toContain("服务器拒绝了这个请求");
  expect(text(refused)).not.toContain("服务器版本不支持");
});

test("the list stays closed until the person verifies, in a sheet", async () => {
  const app = await page("reauth");
  await app.waitFor("id:login-verify-dialog");
  expect(text(app)).toContain("验证码会发到 us***@example.test。");
  await app.press("id:login-verify-send");
  await app.waitFor("id:login-verify-otp");
  await app.type("id:login-verify-otp", "123456");
  await app.waitUntil(() => app.enabled("id:login-verify-confirm"));
  await app.press("id:login-verify-confirm");
  await app.waitFor("id:login-email-change");
  expect(app.shows("id:login-verify-dialog")).toBe(false);
});

test("the recovery code rotation's steps run in a sheet and the new code is shown only there", async () => {
  const app = await page("stepup");
  await app.waitFor("id:login-email-change");
  await app.press("id:login-recovery-open");
  await app.type("id:login-recovery-current", "CURRENT-CODE");
  await app.press("id:login-recovery-send");
  await app.waitFor("id:login-recovery-otp");
  await app.type("id:login-recovery-otp", "123456");
  await app.press("id:login-recovery-generate");
  await app.waitFor("id:recovery-code");
  expect(text(app)).toContain("再输入一遍新恢复码");
  await app.press("id:recovery-saved-checkbox");
  await app.type("id:login-recovery-reenter", "B1-ABCDEFGHJKMNPQRSTVWXYZ2345-ABCD-EFGH-JKMN-PQRS-TVWX-YZ23-4567-89AB");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:login-recovery-dialog", { state: "gone" });
  expect(text(app)).not.toContain("ABCD");
});

test("a pending staged rotation is unresolved after giving up: both codes are kept and it is checked again, never cleared by guess", async () => {
  const app = await page("stagedpending");
  await app.waitFor("id:login-staged");
  expect(text(app)).toContain("新恢复码目前没有生效，旧恢复码目前有效");
  await app.press("id:login-staged-abandon");
  await app.waitFor("id:login-abandon-dialog");
  await app.press("id:login-abandon-confirm");
  await app.waitFor("id:login-abandon-dialog", { state: "gone" });
  expect(text(app)).toContain("已放弃这次更换，但结果还没有最终确定");
  expect(app.shows("id:login-staged")).toBe(true);
  expect(app.shows("id:login-recovery-open")).toBe(false);
  expect(app.shows("id:login-staged-recheck")).toBe(true);
  expect(state(app)).toContain("staged-abandon");
});
