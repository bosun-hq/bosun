import { expect, open, test } from "nsh/test";

// 设置 / 账号与设备 / 登录方式 against the fake account service (testing/SettingsTestApp.tsx, `login=...`). The service's endpoints
// are not available yet: nothing here talks to a relay.

const unwired = /未提供|尚未|未接入|未知|暂不|不可用/;

async function page(mode: string, extra: Record<string, string> = {}) {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { login: mode, ...extra } } });
  await app.press("id:settings-nav:account");
  await app.press("id:settings-manage-login");
  await app.waitFor("id:login-methods-page");
  return app;
}
const state = (app: Awaited<ReturnType<typeof page>>) => app.texts().find(text => text.includes(" | groups:")) ?? "";
const text = (app: Awaited<ReturnType<typeof page>>) => app.texts().join("\n");

test("the page carries the board's sections, rows, copy and controls", async () => {
  const app = await page("1");
  await app.waitFor("id:login-email-change");
  const body = text(app);
  for (const line of [
    "登录方式", "在新设备上登录 Bosun 时使用。登录后，新设备还需要在已有设备上批准才能读取对话。",
    "邮箱", "us***@example.test", "主邮箱", "用验证码登录 · 添加于 9 月 3 日", "更改邮箱",
    "通行密钥", "添加通行密钥", "iCloud 钥匙串", "在这台 Mac mini 上创建 · 上次使用：今天", "1Password", "在 MacBook Pro 上创建 · 上次使用：11 月 20 日",
    "通行密钥保存在你的密码管理器里，Bosun 只保存公钥。",
    "GitHub", "demo-gh", "用 GitHub 账号登录 · 关联于 10 月 12 日", "取消关联",
    "至少要保留一种登录方式。只剩一种时，它的删除按钮会变灰，先添加另一种再删。",
    "恢复码", "重新生成恢复码", "所有登录方式都丢失时，用恢复码找回账号。生成新码后，旧的那份立即失效。", "重新生成…",
  ]) expect(body).toContain(line);
  expect(body).not.toMatch(unwired);
  // Delete lives in the ⋯ menu, not on the row.
  expect(app.shows("id:login-passkey-menu:pk-icloud")).toBe(true);
  expect(app.shows("id:login-passkey-delete:pk-icloud")).toBe(false);
  // The recovery code is not on the page: only inside its dialog.
  expect(state(app)).toContain("groups:none");
});

test("nothing is drawn as a control while the list loads, and a failed read says so and retries", async () => {
  const slow = await page("slow");
  await slow.waitFor("id:login-methods-loading");
  for (const id of ["login-email-change", "login-passkey-add", "login-recovery-open", "login-github-unlink"]) expect(slow.shows(`id:${id}`)).toBe(false);
  await slow.press("id:login-release");
  await slow.waitFor("id:login-email-change");
  expect(slow.shows("id:login-methods-loading")).toBe(false);

  const failing = await page("faillist");
  await failing.waitFor("id:login-methods-error");
  expect(text(failing)).toContain("无法读取登录方式，请重试。");
  expect(failing.shows("id:login-email-change")).toBe(false);
  await failing.press("id:login-methods-retry");
  await failing.waitFor("id:login-email-change");
  expect(failing.shows("id:login-methods-error")).toBe(false);
});

test("when this client cannot add a passkey the control is not drawn; the rest of the page stays", async () => {
  const app = await page("nopasskey");
  await app.waitFor("id:login-email-change");
  expect(app.shows("id:login-passkey-add")).toBe(false);
  expect(app.shows("id:login-passkey:pk-icloud")).toBe(true);
  const none = await page("nolist");
  await none.waitFor("id:login-email-change");
  // No passkeys and nothing to add: the section is not drawn at all.
  expect(text(none)).not.toContain("通行密钥保存在你的密码管理器里");
  expect(none.shows("id:login-passkey-add")).toBe(false);
  expect(none.shows("id:login-github-unlink")).toBe(false);
});

test("deleting a passkey: the ⋯ menu, the board's dialog, and the list changes only after the service confirmed", async () => {
  const app = await page("1");
  await app.waitFor("id:login-passkey-menu:pk-1password");
  await app.press("id:login-passkey-menu:pk-1password");
  expect(app.shows("id:login-passkey-delete:pk-1password >> text:删除")).toBe(true);
  await app.press("id:login-passkey-delete:pk-1password");
  await app.waitFor("id:login-delete-dialog");
  const body = text(app);
  for (const line of ["删除通行密钥「1Password」?", "之后不能再用它登录 Bosun", "密码管理器里的那条记录需要你自己删除", "已经登录的设备不受影响", "取消", "删除"]) expect(body).toContain(line);
  // 取消 changes nothing and asks the service nothing.
  await app.press("id:login-delete-cancel");
  await app.waitFor("id:login-delete-dialog", { state: "gone" });
  expect(state(app)).not.toContain("remove");
  expect(app.shows("id:login-passkey:pk-1password")).toBe(true);
  await app.press("id:login-passkey-menu:pk-1password");
  await app.press("id:login-passkey-delete:pk-1password");
  await app.press("id:login-delete-confirm");
  await app.waitFor("id:login-delete-dialog", { state: "gone" });
  expect(state(app)).toContain("remove:pk-1password");
  expect(app.shows("id:login-passkey:pk-1password")).toBe(false);
  expect(app.shows("id:login-passkey:pk-icloud")).toBe(true);
});

test("the last removable method cannot be deleted or unlinked: the blocked dialog explains and nothing is sent", async () => {
  const app = await page("last");
  await app.waitFor("id:login-passkey-menu:pk-icloud");
  await app.press("id:login-passkey-menu:pk-icloud");
  await app.press("id:login-passkey-delete:pk-icloud");
  await app.waitFor("id:login-blocked-dialog");
  const body = text(app);
  expect(body).toContain("无法删除");
  expect(body).toContain("「iCloud 钥匙串」是你唯一的登录方式。请先添加另一个通行密钥，或者关联 GitHub，再删除它。");
  expect(body).toContain("知道了");
  expect(app.shows("id:login-delete-dialog")).toBe(false);
  await app.press("id:login-blocked-ok");
  await app.waitFor("id:login-blocked-dialog", { state: "gone" });
  expect(state(app)).not.toContain("remove");
  expect(app.shows("id:login-passkey:pk-icloud")).toBe(true);

  const github = await page("githubonly");
  await github.waitFor("id:login-github-unlink");
  await github.press("id:login-github-unlink");
  await github.waitFor("id:login-blocked-dialog");
  expect(text(github)).toContain("无法取消关联");
  expect(state(github)).not.toContain("unlink");
  await github.press("id:login-blocked-ok");
  expect(github.shows("id:login-github")).toBe(false);
});

test("取消关联 unlinks GitHub and the row goes only after the list is read again", async () => {
  const app = await page("1");
  await app.waitFor("id:login-github-unlink");
  await app.press("id:login-github-unlink");
  await app.waitFor("id:login-github-unlink", { state: "gone" });
  expect(state(app)).toContain("unlink");
  expect(text(app)).not.toContain("demo-gh");
  expect(app.shows("id:login-passkey:pk-icloud")).toBe(true);
});

test("a deletion whose reply was lost is settled by the service's own list, never reported as success by guess", async () => {
  const app = await page("lostremove");
  await app.waitFor("id:login-passkey-menu:pk-1password");
  await app.press("id:login-passkey-menu:pk-1password");
  await app.press("id:login-passkey-delete:pk-1password");
  await app.press("id:login-delete-confirm");
  // The reply never came, the list was read again and no longer has it: the dialog closes on that evidence.
  await app.waitFor("id:login-delete-dialog", { state: "gone" });
  expect(app.shows("id:login-passkey:pk-1password")).toBe(false);
  expect(state(app)).toContain("list remove:pk-1password list");
});

test("changing the email takes two steps and the address changes only after the code is accepted", async () => {
  const app = await page("1");
  await app.waitFor("id:login-email-change");
  await app.press("id:login-email-change");
  await app.waitFor("id:login-email-dialog");
  let body = text(app);
  for (const line of ["更改登录邮箱", "验证码会发到新邮箱。验证通过前，旧邮箱仍然可以登录。", "新邮箱", "取消", "发送验证码"]) expect(body).toContain(line);
  // Not an address: the button cannot be pressed and nothing is sent.
  await app.type("id:login-email-input", "not-an-address");
  await expect(app.press("id:login-email-send")).rejects.toThrow(/disabled/);
  expect(state(app)).not.toContain("start");
  // The address in use is refused with its own line, and nothing is sent.
  await app.clear("id:login-email-input");
  await app.type("id:login-email-input", "US***@example.test");
  await app.clear("id:login-email-input");
  await app.type("id:login-email-input", "user@example.test");
  await app.press("id:login-email-send");
  await app.waitFor("id:login-email-error");
  expect(text(app)).toContain("这已经是当前的登录邮箱。");
  expect(state(app)).not.toContain("start");
  await app.clear("id:login-email-input");
  await app.type("id:login-email-input", "user@example.com");
  await app.press("id:login-email-send");
  await app.waitFor("id:login-email-otp");
  expect(state(app)).toContain("start:address:16");
  body = text(app);
  for (const line of ["输入验证码", "已发送到 user@example.com。", "没收到？", "上一步", "确认更改"]) expect(body).toContain(line);
  expect(body).toMatch(/\d+ 秒后可以重新发送。/);
  // The old address is untouched until the code is accepted.
  expect(text(app)).toContain("us***@example.test");
  // 上一步 keeps the typed address.
  await app.press("id:login-email-back");
  await app.waitFor("id:login-email-input");
  expect(app.value("id:login-email-input")).toBe("user@example.com");
  await app.press("id:login-email-send");
  await app.waitFor("id:login-email-otp");
  // A wrong code is refused in the dialog's own words and changes nothing.
  await app.type("id:login-email-otp", "000000");
  await app.press("id:login-email-confirm");
  await app.waitFor("id:login-email-error");
  expect(text(app)).toContain("验证码不正确，请检查后重试。");
  expect(text(app)).toContain("us***@example.test");
  await app.paste("id:login-email-otp", { text: "123456" });
  await app.press("id:login-email-confirm");
  await app.waitFor("id:login-email-dialog", { state: "gone" });
  expect(state(app)).toContain("confirm:address:16 code:6");
  expect(text(app)).toContain("us***@example.com");
  expect(text(app)).not.toContain("us***@example.test");
});

test("the change-email dialog asks before a typed address is dropped", async () => {
  const app = await page("1");
  await app.waitFor("id:login-email-change");
  await app.press("id:login-email-change");
  await app.waitFor("id:login-email-dialog");
  await app.keyboard.press("escape");
  await app.waitFor("id:login-email-dialog", { state: "gone" });
  await app.press("id:login-email-change");
  await app.type("id:login-email-input", "user@example.com");
  await app.keyboard.press("escape");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-discard");
  await app.waitFor("id:login-email-dialog", { state: "gone" });
  expect(state(app)).not.toContain("start");
});

test("adding a passkey closes the dialog and lists the new one after the service confirmed", async () => {
  const app = await page("1");
  await app.waitFor("id:login-passkey-add");
  await app.press("id:login-passkey-add");
  // The fake settles at once: the dialog closes and the list is read again.
  await app.waitFor("id:login-add-dialog", { state: "gone" });
  expect(state(app)).toContain("add");
  expect(app.shows("id:login-passkey:pk-new-4")).toBe(true);
  expect(text(app)).toContain("新的通行密钥");
});

test("the add-passkey dialog shows the board's copy while the system window is open", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { login: "holdadd" } } });
  await app.press("id:settings-nav:account");
  await app.press("id:settings-manage-login");
  await app.waitFor("id:login-passkey-add");
  await app.press("id:login-passkey-add");
  await app.waitFor("id:login-add-waiting");
  const body = text(app);
  for (const line of ["添加通行密钥", "接下来会弹出系统的通行密钥窗口，按提示用 Touch ID 或密码管理器保存。", "等待系统窗口…", "取消"]) expect(body).toContain(line);
  await app.press("id:login-add-cancel");
  await app.waitFor("id:login-add-dialog", { state: "gone" });
  expect(app.shows("id:login-passkey:pk-new-4")).toBe(false);
});

test("regenerating the recovery code: warning, then the code only inside the dialog until saved, then wiped", async () => {
  const app = await page("1");
  await app.waitFor("id:login-recovery-open");
  await app.press("id:login-recovery-open");
  await app.waitFor("id:login-recovery-dialog");
  let body = text(app);
  for (const line of ["重新生成恢复码？", "旧的恢复码会立即失效。请准备好保存新码的地方。", "生成后只显示一次，需要确认已保存才能关闭。", "取消", "生成新恢复码"]) expect(body).toContain(line);
  expect(body).not.toContain("ABCD");
  // 取消 asks the service nothing.
  await app.press("id:login-recovery-cancel");
  await app.waitFor("id:login-recovery-dialog", { state: "gone" });
  expect(state(app)).not.toContain("regenerate");
  await app.press("id:login-recovery-open");
  await app.press("id:login-recovery-generate");
  await app.waitFor("id:recovery-code");
  body = text(app);
  for (const line of ["保存你的恢复码", "ABCD", "复制", "保存为文件", "打印", "我已把恢复码保存在安全的地方", "继续"]) expect(body).toContain(line);
  expect(state(app)).toContain("groups:live");
  // Nothing dismisses it before the person confirmed saving: not Escape, and 继续 waits for the checkbox.
  await app.keyboard.press("escape");
  expect(app.shows("id:login-recovery-dialog")).toBe(true);
  await expect(app.press("id:enrollment-saved")).rejects.toThrow(/disabled/);
  expect(app.shows("id:login-recovery-dialog")).toBe(true);
  expect(state(app)).toContain("saved:false");
  await app.press("id:recovery-saved-checkbox");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:login-recovery-dialog", { state: "gone" });
  // Closed: the groups were overwritten and the code is nowhere on the page, in a label or in the state line.
  for (let attempt = 0; attempt < 50 && !state(app).includes("groups:wiped"); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
  expect(state(app)).toContain("saved:true");
  expect(text(app)).not.toContain("ABCD");
  expect(state(app)).not.toContain("ABCD");
});

async function newCode(mode: string) {
  const app = await page(mode);
  await app.press("id:login-recovery-open");
  await app.press("id:login-recovery-generate");
  await app.waitFor("id:recovery-code");
  return app;
}

test("a new recovery code holds the window: ⌘, Escape and the scrim do nothing until it is saved", async () => {
  const app = await open("./testing/LoginShellApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-nav:account");
  await app.press("id:settings-nav:account");
  await app.press("id:settings-manage-login");
  await app.press("id:login-recovery-open");
  await app.press("id:login-recovery-generate");
  await app.waitFor("id:recovery-code");
  await app.keyboard.press("mod+,");
  expect(app.shows("id:chat-settings")).toBe(true);
  expect(app.shows("id:login-recovery-dialog")).toBe(true);
  await app.keyboard.press("escape");
  expect(app.shows("id:login-recovery-dialog")).toBe(true);
  // A press where the settings close button is lands on the scrim, which does nothing; the dialog has no 取消 once the code exists.
  await expect(app.press("id:chat-settings-close")).rejects.toMatchObject({ code: "ERR_NSH_TEST_COVERED" });
  expect(app.shows("id:login-recovery-dialog")).toBe(true);
  expect(app.shows("id:login-recovery-cancel")).toBe(false);
  expect(app.shows("id:chat-settings")).toBe(true);
  // Saved: the dialog closes, and ⌘, closes settings again.
  await app.press("id:recovery-saved-checkbox");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:login-recovery-dialog", { state: "gone" });
  await app.keyboard.press("mod+,");
  await app.waitFor("id:chat-settings", { state: "gone" });
});

test("before a code exists the dialog closes freely, and ⌘, is not held", async () => {
  const app = await open("./testing/LoginShellApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.keyboard.press("mod+,");
  await app.press("id:settings-nav:account");
  await app.press("id:settings-manage-login");
  await app.press("id:login-recovery-open");
  await app.waitFor("id:login-recovery-dialog");
  await app.keyboard.press("escape");
  await app.waitFor("id:login-recovery-dialog", { state: "gone" });
  await app.keyboard.press("mod+,");
  await app.waitFor("id:chat-settings", { state: "gone" });
});

test("a failed confirmation keeps the code on screen, offers a retry and a leave that asks first; the old code stays valid", async () => {
  const app = await newCode("failsave");
  expect(state(app)).toContain("recovery:staged");
  await app.press("id:recovery-saved-checkbox");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:login-recovery-error");
  const body = text(app);
  expect(body).toContain("没能确认已保存。新恢复码是否已生效还不确定，旧恢复码可能已经失效：请先复制、保存或打印这份新码，再点继续重试；也可以离开，之后在恢复码一栏继续完成。");
  // The code is still shown and the dialog is still there.
  expect(body).toContain("ABCD");
  expect(app.shows("id:login-recovery-leave")).toBe(true);
  // Escape and 离开 ask; 返回查看 would keep everything.
  await app.keyboard.press("escape");
  await app.waitFor("id:discard-confirm");
  expect(text(app)).toContain("放弃新恢复码?");
  await app.press("id:discard-keep");
  await app.waitFor("id:recovery-code");
  expect(text(app)).toContain("ABCD");
  await app.press("id:login-recovery-leave");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-discard");
  await app.waitFor("id:login-recovery-dialog", { state: "gone" });
  // Leaving left the account on its old code, and the groups were cleared.
  for (let attempt = 0; attempt < 50 && !state(app).includes("groups:wiped"); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
  expect(state(app)).toContain("recovery:staged");
  expect(state(app)).toContain("groups:wiped");
  expect(text(app)).not.toContain("ABCD");
});

test("after a failed confirmation the same code can be confirmed again", async () => {
  const app = await newCode("failsave");
  await app.press("id:recovery-saved-checkbox");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:login-recovery-error");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:login-recovery-dialog", { state: "gone" });
  for (let attempt = 0; attempt < 50 && !state(app).includes("recovery:new"); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
  expect(state(app)).toContain("recovery:new");
});

test("the resend link appears when the countdown ends and asks the service again", async () => {
  const app = await page("fastresend");
  await app.press("id:login-email-change");
  await app.type("id:login-email-input", "user@example.com");
  await app.press("id:login-email-send");
  await app.waitFor("id:login-email-otp");
  await app.type("id:login-email-otp", "12");
  await app.waitFor("id:login-email-resend");
  expect(app.shows("id:login-email-wait")).toBe(false);
  await app.press("id:login-email-resend");
  await app.waitFor("id:login-email-wait");
  expect(state(app)).toContain("start:address:16 start:address:16");
  // The digits typed for the first code are gone.
  expect(app.value("id:login-email-otp")).toBe("");
});

async function changeEmail(app: Awaited<ReturnType<typeof page>>) {
  await app.press("id:login-email-change");
  await app.type("id:login-email-input", "user@example.com");
  await app.press("id:login-email-send");
  await app.waitFor("id:login-email-otp");
  await app.type("id:login-email-otp", "123456");
  await app.press("id:login-email-confirm");
}

test("a lost reply to the email confirmation is settled by the service's list: applied means done", async () => {
  const app = await page("lostconfirm");
  await changeEmail(app);
  await app.waitFor("id:login-email-dialog", { state: "gone" });
  expect(text(app)).toContain("us***@example.com");
});

test("an unconfirmed email change says so in the dialog and leaves the address as the service has it", async () => {
  const app = await page("offlineconfirm");
  await changeEmail(app);
  await app.waitFor("id:login-email-error");
  expect(text(app)).toContain("没有收到确认，邮箱可能已经更改。请核对列表。");
  expect(text(app)).toContain("us***@example.test");
  expect(text(app)).not.toContain("us***@example.com");
  expect(app.shows("id:login-email-dialog")).toBe(true);
});

test("a list that cannot be read after a change keeps what was shown and says it may be out of date", async () => {
  const app = await page("stale");
  await app.press("id:login-passkey-menu:pk-1password");
  await app.press("id:login-passkey-delete:pk-1password");
  await app.press("id:login-delete-confirm");
  await app.waitFor("id:login-methods-stale");
  expect(text(app)).toContain("未能读取最新的登录方式，显示的可能不是最新状态。");
  // The removal was confirmed by the service, but the list is not changed on a guess.
  expect(app.shows("id:login-passkey:pk-1password")).toBe(true);
  expect(app.shows("id:login-methods-retry")).toBe(true);
});

test("a passkey already removed elsewhere closes the dialog once the list agrees", async () => {
  const app = await page("goneremove");
  await app.press("id:login-passkey-menu:pk-1password");
  await app.press("id:login-passkey-delete:pk-1password");
  await app.press("id:login-delete-confirm");
  await app.waitFor("id:login-delete-dialog", { state: "gone" });
  expect(app.shows("id:login-passkey:pk-1password")).toBe(false);
});

test("an unlink whose reply was lost says so under the row and keeps it until the list says otherwise", async () => {
  const app = await page("failunlink");
  await app.press("id:login-github-unlink");
  await app.waitFor("id:login-methods-notice");
  expect(text(app)).toContain("没有收到确认，GitHub 可能已经取消关联。请核对列表。");
  expect(app.shows("id:login-github-unlink")).toBe(true);
});

// ---- the production seam: probe, verification, the recovery rotation's extra steps ----

test("a server without the endpoints says so in the page: no controls, no empty page, no web fallback", async () => {
  const app = await page("unsupported");
  await app.waitFor("id:login-methods-unsupported");
  const body = text(app);
  expect(body).toContain("服务器版本不支持");
  expect(body).toContain("请让服务器管理员更新到新版本");
  expect(app.shows("id:login-methods-recheck")).toBe(true);
  for (const id of ["login-email-change", "login-passkey-add", "login-recovery-open", "login-github-unlink", "login-methods-error"]) {
    expect(app.shows(`id:${id}`)).toBe(false);
  }
  // Only the probe was asked: the list was never read from a server that cannot answer it.
  expect(state(app)).toContain("probe");
  expect(state(app)).not.toContain("list");
});

test("a server that has the endpoints is probed once, then the list is read", async () => {
  const app = await page("supported");
  await app.waitFor("id:login-email-change");
  expect(state(app)).toMatch(/^probe list /);
  expect(app.shows("id:login-methods-unsupported")).toBe(false);
});

test("the list stays closed until the person verifies: a code to the known address, then the list", async () => {
  const app = await page("reauth");
  await app.waitFor("id:login-verify-dialog");
  expect(app.shows("id:login-email-change")).toBe(false);
  expect(text(app)).toContain("验证码会发到 us***@example.test。");
  // The address is known, so it is not asked for; no passkey control without a platform passkey.
  expect(app.shows("id:login-verify-email")).toBe(false);
  expect(app.shows("id:login-verify-passkey")).toBe(false);
  await app.press("id:login-verify-send");
  await app.waitFor("id:login-verify-otp");
  expect(text(app)).toContain("已发送到 us***@example.test。");
  await app.type("id:login-verify-otp", "000000");
  await app.press("id:login-verify-confirm");
  await app.waitFor("id:login-verify-error");
  expect(text(app)).toContain("验证码不正确，请检查后重试。");
  await app.paste("id:login-verify-otp", { text: "123456" });
  await app.press("id:login-verify-confirm");
  await app.waitFor("id:login-email-change");
  expect(app.shows("id:login-verify-dialog")).toBe(false);
  expect(state(app)).toContain("reauth-send:address:17");
  expect(state(app)).toContain("reauth-verify:address:17 code:6");
});

test("dismissing the verification leaves a way back to it, never an empty page", async () => {
  const app = await page("reauth");
  await app.waitFor("id:login-verify-dialog");
  await app.press("id:login-verify-cancel");
  await app.waitFor("id:login-verify-dialog", { state: "gone" });
  expect(text(app)).toContain("需要先验证身份，才能查看和更改登录方式。");
  await app.press("id:login-methods-verify");
  await app.waitFor("id:login-verify-dialog");
});

test("an address this client does not know is typed, and a passkey is offered only when the port can make one", async () => {
  const typed = await page("reauthtype");
  await typed.waitFor("id:login-verify-email");
  expect(typed.shows("id:login-verify-passkey")).toBe(false);
  await typed.type("id:login-verify-email", "user@example.test");
  await typed.press("id:login-verify-send");
  await typed.waitFor("id:login-verify-otp");
  await typed.type("id:login-verify-otp", "123456");
  await typed.press("id:login-verify-confirm");
  await typed.waitFor("id:login-email-change");

  const passkey = await page("reauthpasskey");
  await passkey.waitFor("id:login-verify-passkey");
  await passkey.press("id:login-verify-passkey");
  await passkey.waitFor("id:login-email-change");
  expect(state(passkey)).toContain("reauth-passkey");
});

test("a session the service no longer accepts sends the person back to verify, and the change is not claimed", async () => {
  const app = await page("reauthstale");
  await app.waitFor("id:login-verify-dialog");
  await app.press("id:login-verify-send");
  await app.waitFor("id:login-verify-otp");
  await app.type("id:login-verify-otp", "123456");
  await app.press("id:login-verify-confirm");
  await app.waitFor("id:login-email-change");
  await app.press("id:login-passkey-menu:pk-icloud");
  await app.press("id:login-passkey-delete:pk-icloud");
  await app.press("id:login-delete-confirm");
  // The service refused for want of a fresh sign-in: the dialog gives way to the verification, and the passkey is still listed after it.
  await app.waitFor("id:login-verify-dialog");
  expect(app.shows("id:login-delete-dialog")).toBe(false);
  await app.press("id:login-verify-send");
  await app.waitFor("id:login-verify-otp");
  await app.type("id:login-verify-otp", "123456");
  await app.press("id:login-verify-confirm");
  await app.waitFor("id:login-passkey:pk-icloud");
});

test("leaving the page closes the port's session", async () => {
  const app = await page("supported");
  await app.waitFor("id:login-email-change");
  await app.press("id:settings-nav:privacy");
  expect(app.shows("id:login-methods-page")).toBe(false);
  for (let attempt = 0; attempt < 50 && !state(app).includes("close"); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
  expect(state(app)).toContain("close");
});

test("regenerating with the rotation's extra steps: current code, a one-time code, the code typed again", async () => {
  const app = await page("stepup");
  await app.waitFor("id:login-email-change");
  await app.press("id:login-recovery-open");
  // The board's warning, plus the current code the rotation needs.
  expect(text(app)).toContain("旧的恢复码会立即失效。请准备好保存新码的地方。");
  expect(app.shows("id:login-recovery-current")).toBe(true);
  expect(app.shows("id:login-recovery-email")).toBe(false);
  expect(app.enabled("id:login-recovery-send")).toBe(false);
  await app.type("id:login-recovery-current", "WRONG-CODE");
  await app.press("id:login-recovery-send");
  await app.waitFor("id:login-recovery-otp");
  await app.type("id:login-recovery-otp", "123456");
  await app.press("id:login-recovery-generate");
  await app.waitFor("id:login-recovery-error");
  expect(text(app)).toContain("当前恢复码不正确，请核对你保存的那份。");
  expect(app.shows("id:recovery-code")).toBe(false);
  // Back on the first step: the wrong current code is replaced.
  await app.clear("id:login-recovery-current");
  await app.type("id:login-recovery-current", "CURRENT-CODE");
  await app.press("id:login-recovery-send");
  await app.waitFor("id:login-recovery-otp");
  await app.type("id:login-recovery-otp", "123456");
  await app.press("id:login-recovery-generate");
  await app.waitFor("id:recovery-code");
  // A rotated code has its B1 and account parts above the eight groups; 继续 waits for the checkbox and for the code typed again.
  expect(text(app)).toContain("B1-ABCDEFGHJKMNPQRSTVWXYZ2345");
  expect(text(app)).toContain("再输入一遍新恢复码");
  await app.press("id:recovery-saved-checkbox");
  expect(app.enabled("id:enrollment-saved")).toBe(false);
  await app.type("id:login-recovery-reenter", "B1-ABCDEFGHJKMNPQRSTVWXYZ2345-ABCD-EFGH-JKMN-PQRS-TVWX-YZ23-4567-WRONG");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:login-recovery-error");
  expect(text(app)).toContain("输入的新恢复码与上面显示的不一致，请核对后重试。");
  await app.clear("id:login-recovery-reenter");
  await app.type("id:login-recovery-reenter", "B1-ABCDEFGHJKMNPQRSTVWXYZ2345-ABCD-EFGH-JKMN-PQRS-TVWX-YZ23-4567-89AB");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:login-recovery-dialog", { state: "gone" });
  expect(state(app)).toContain("saved:true");
  expect(state(app)).toContain("recovery:new");
});

test("a prepared recovery code that is not activated is forgotten when its dialog closes", async () => {
  const app = await page("stepup");
  await app.waitFor("id:login-email-change");
  await app.press("id:login-recovery-open");
  await app.type("id:login-recovery-current", "CURRENT-CODE");
  await app.press("id:login-recovery-send");
  await app.waitFor("id:login-recovery-otp");
  await app.type("id:login-recovery-otp", "123456");
  await app.press("id:login-recovery-generate");
  await app.waitFor("id:recovery-code");
  await app.press("id:recovery-saved-checkbox");
  await app.type("id:login-recovery-reenter", "x");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:login-recovery-leave");
  await app.press("id:login-recovery-leave");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-discard");
  await app.waitFor("id:login-recovery-dialog", { state: "gone" });
  // The service probe polls every 100ms, independently of the dialog's exit.
  await app.waitUntil(() => state(app).includes("discard"), { timeout: 500 });
  expect(state(app)).toContain("discard");
  expect(state(app)).toContain("groups:wiped");
});

// ---- a refused origin, and a rotation that was journalled and did not finish ----

/** Waits until a line is on screen (the page's own words, matched as a part of its text). */
async function shows(app: Awaited<ReturnType<typeof page>>, line: string) {
  for (let attempt = 0; attempt < 50 && !text(app).includes(line); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
  expect(text(app)).toContain(line);
}

test("a server that refuses the request's origin says so, apart from a server that is too old", async () => {
  const app = await page("forbidden");
  await app.waitFor("id:login-methods-forbidden");
  const body = text(app);
  expect(body).toContain("服务器拒绝了这个请求");
  expect(body).toContain("请检查服务器配置的访问地址是否与应用连接的地址一致");
  expect(body).not.toContain("服务器版本不支持");
  expect(app.shows("id:login-methods-unsupported")).toBe(false);
  expect(app.shows("id:login-methods-recheck")).toBe(true);
  for (const id of ["login-email-change", "login-recovery-open", "login-methods-error"]) expect(app.shows(`id:${id}`)).toBe(false);
});

test("a pending rotation found on opening says which code works and can be finished", async () => {
  const app = await page("stagedpending");
  await app.waitFor("id:login-staged");
  expect(text(app)).toContain("上一次更换恢复码还没有完成");
  expect(text(app)).toContain("新恢复码目前没有生效，旧恢复码目前有效，但这次更换仍可能生效。旧恢复码和新恢复码都请保管好，直到确认。");
  // The regenerate row is replaced, not offered beside it.
  expect(app.shows("id:login-recovery-open")).toBe(false);
  await app.press("id:login-staged-resume");
  await app.waitFor("id:login-resume-dialog");
  expect(app.enabled("id:login-resume-send")).toBe(false);
  await app.type("id:login-resume-current", "WRONG");
  await app.type("id:login-resume-new", "NEW-CODE");
  await app.press("id:login-resume-send");
  await app.waitFor("id:login-resume-otp");
  await app.type("id:login-resume-otp", "123456");
  await app.press("id:login-resume-finish");
  await app.waitFor("id:login-resume-error");
  expect(text(app)).toContain("恢复码不正确，请核对当前恢复码和新恢复码。");
  // Back on the first step.
  await app.press("id:login-resume-back");
  await app.clear("id:login-resume-current");
  await app.type("id:login-resume-current", "CURRENT-CODE");
  await app.press("id:login-resume-send");
  await app.waitFor("id:login-resume-otp");
  await app.type("id:login-resume-otp", "123456");
  await app.press("id:login-resume-finish");
  await app.waitFor("id:login-resume-dialog", { state: "gone" });
  expect(text(app)).toContain("新恢复码已生效，旧恢复码已失效。");
  expect(app.shows("id:login-staged")).toBe(false);
  expect(app.shows("id:login-recovery-open")).toBe(true);
  expect(state(app)).toContain("recovery:new");
});

test("giving up on a pending rotation keeps it unresolved: both codes are kept, nothing is cleared, and a check says which one works", async () => {
  const app = await page("stagedpending");
  await app.waitFor("id:login-staged");
  await app.press("id:login-staged-abandon");
  await app.waitFor("id:login-abandon-dialog");
  expect(text(app)).toContain("服务器可能还会收到这次更换");
  expect(text(app)).toContain("旧恢复码和新恢复码都请保管好");
  await app.press("id:login-abandon-cancel");
  await app.waitFor("id:login-abandon-dialog", { state: "gone" });
  expect(app.shows("id:login-staged")).toBe(true);
  await app.press("id:login-staged-abandon");
  await app.press("id:login-abandon-confirm");
  await app.waitFor("id:login-abandon-dialog", { state: "gone" });
  // Still unresolved: shown as such, no regenerate, a check and a way to finish; the service was asked, nothing was cleared.
  expect(text(app)).toContain("已放弃这次更换，但结果还没有最终确定");
  expect(text(app)).toContain("上一次更换还没有最终确定");
  expect(app.shows("id:login-staged")).toBe(true);
  expect(app.shows("id:login-recovery-open")).toBe(false);
  expect(app.shows("id:login-staged-abandon")).toBe(false);
  expect(app.shows("id:login-staged-recheck")).toBe(true);
  expect(state(app)).toContain("staged-abandon");
  expect(state(app)).toContain("staged-status");
  // A check that still finds nothing says so, and keeps both codes in play.
  await app.press("id:login-staged-recheck");
  await shows(app, "重新检查：服务器上还没有这次更换");
  expect(app.shows("id:login-recovery-open")).toBe(false);
});

test("a commit that lands after the person gave up is found by the next check: the new code is the one that works", async () => {
  const app = await page("stagedlands");
  await app.waitFor("id:login-staged");
  await app.press("id:login-staged-abandon");
  await app.press("id:login-abandon-confirm");
  await app.waitFor("id:login-abandon-dialog", { state: "gone" });
  expect(text(app)).toContain("已放弃这次更换，但结果还没有最终确定");
  await app.press("id:login-staged-recheck");
  await shows(app, "重新检查：这次更换已经生效。新恢复码有效，旧恢复码已失效。");
  expect(text(app)).toContain("新恢复码已经生效");
  expect(app.shows("id:login-recovery-open")).toBe(false);
  // Confirming with the new code is what clears it.
  await app.press("id:login-staged-resume");
  await app.type("id:login-resume-new", "NEW-CODE");
  await app.press("id:login-resume-finish");
  await app.waitFor("id:login-resume-dialog", { state: "gone" });
  expect(app.shows("id:login-staged")).toBe(false);
  expect(app.shows("id:login-recovery-open")).toBe(true);
});

test("a staged rotation that cannot be read does not offer a new one: it says so and checks again", async () => {
  const app = await page("stagedunknown");
  await app.waitFor("id:login-staged-unknown");
  expect(text(app)).toContain("无法读取上一次更换恢复码的状态");
  expect(text(app)).toContain("在确认之前不能重新生成恢复码");
  expect(app.shows("id:login-recovery-open")).toBe(false);
  await app.press("id:login-staged-recheck");
  await app.waitFor("id:login-staged");
  expect(app.shows("id:login-staged-unknown")).toBe(false);
  expect(app.shows("id:login-recovery-open")).toBe(false);
});

test("an active staged rotation is confirmed with the new code and cannot be abandoned", async () => {
  const app = await page("stagedactive");
  await app.waitFor("id:login-staged");
  expect(text(app)).toContain("新恢复码已经生效");
  expect(text(app)).toContain("旧恢复码已失效");
  expect(app.shows("id:login-staged-abandon")).toBe(false);
  await app.press("id:login-staged-resume");
  await app.waitFor("id:login-resume-dialog");
  expect(app.shows("id:login-resume-current")).toBe(false);
  await app.type("id:login-resume-new", "NEW-CODE");
  await app.press("id:login-resume-finish");
  await app.waitFor("id:login-resume-dialog", { state: "gone" });
  expect(text(app)).toContain("新恢复码已生效，旧恢复码已失效。");
  expect(app.shows("id:login-staged")).toBe(false);
});

test("a staged rotation the list moved past is cleared and the page says which code to use", async () => {
  const app = await page("stagedended");
  await app.waitFor("id:login-recovery-note");
  expect(text(app)).toContain("上一次更换没有生效，已丢弃。请使用你最近一次确认保存的恢复码。");
  expect(app.shows("id:login-recovery-open")).toBe(true);
  expect(app.shows("id:login-staged")).toBe(false);
});
