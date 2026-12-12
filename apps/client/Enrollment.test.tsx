import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

// `install` injects the daemon installer address the app does not have yet (#679); the app itself passes none.
const fixture = (mode: string, install?: string) => open("./testing/EnrollmentTestApp.tsx", {
  platform: "macos", width: 1200, height: 800, clock: {},
  host: { params: { mode, ...(install !== undefined && { install }) } },
});

test("the Mac enrollment gate fails closed while enrollment is unavailable", async () => {
  const app = await fixture("unavailable");
  await app.waitFor("id:enrollment-sign-in");
  await app.press("id:enrollment-sign-in");
  await app.waitFor("id:enrollment-error");
  expect(app.texts().join(" ")).toContain("当前版本无法连接账号服务。请更新 Bosun 后重试。");
  expect(app.shows("id:timeline")).toBe(false);
});

test("a locked database key offers a way back without clearing local data", async () => {
  const app = await fixture("locked");
  await app.waitFor("id:enrollment-error");
  const text = app.texts().join(" ");
  expect(text).toContain("解锁登录钥匙串，再重新打开 Bosun");
  expect(text).toContain("关闭新版并打开之前可用的版本");
  expect(text).toContain("保留钥匙串项目和本地数据");
  expect(app.shows("id:enrollment-discard-local")).toBe(false);
});

test("the local recovery controller requires confirmation and can retry an incomplete reset", async () => {
  const app = await fixture("recovery-probe");
  await app.waitFor("text:email available local_recovery_required");
  await app.press("id:recovery-confirm");
  await app.waitFor("text:reads 1 resets 0");
  await app.press("id:recovery-request");
  await app.waitFor("text:email confirming local_recovery_required");
  await app.press("id:recovery-cancel");
  await app.press("id:recovery-confirm");
  await app.waitFor("text:reads 1 resets 0");
  await app.press("id:recovery-request");
  await app.press("id:recovery-confirm");
  await app.waitFor("text:email available local_recovery_pending");
  await app.waitFor("text:reads 1 resets 1");
  await app.press("id:recovery-request");
  await app.press("id:recovery-confirm");
  await app.waitFor("text:email none ok");
  await app.waitFor("text:reads 1 resets 2");
});

test("the local recovery controller retries a locked key without offering reset", async () => {
  const app = await fixture("recovery-locked");
  await app.waitFor("text:email none store_locked");
  await app.press("id:recovery-request");
  await app.press("id:recovery-confirm");
  await app.waitFor("text:reads 1 resets 0");
  await app.press("id:recovery-retry");
  await app.waitFor("text:email none ok");
  await app.waitFor("text:reads 2 resets 0");
});

for (const mode of ["first", "otp"]) {
  test("a new account without a local owner opens the workspace with no recovery challenge: " + mode, async () => {
    const app = await fixture(mode);
    if (mode === "otp") {
      await app.waitFor("id:enrollment-email");
      await app.type("id:enrollment-email", "first@example.test");
      await app.press("id:enrollment-submit-sign-in");
      await app.waitFor("id:enrollment-otp");
      await app.type("id:enrollment-otp", "123456");
    } else await app.press("id:enrollment-sign-in");
    await app.waitFor("id:timeline");
    for (const id of ["recovery-code", "recovery-group-3", "enrollment-confirm-secret", "enrollment-replace-data"]) {
      expect(app.shows("id:" + id)).toBe(false);
    }
    app.dispose();
  });
}

test("replacing the local owner reveals recovery once and gates the desktop", async () => {
  const app = await fixture("first-replace");
  await app.press("id:enrollment-sign-in");
  await app.waitFor("id:recovery-code");
  expect(app.shows("id:timeline")).toBe(false);
  expect(app.enabled("id:enrollment-saved")).toBe(false);
  expect(app.shows("id:recovery-code")).toBe(true);
  await app.press("id:recovery-saved-checkbox");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:enrollment-replace-data");
  await app.waitFor("id:recovery-group-3");
  expect(app.shows("id:recovery-code")).toBe(false);

  await app.type("id:recovery-group-3", "FAIL");
  await app.type("id:recovery-group-6", "T6WC");
  await app.press("id:enrollment-confirm-secret");
  await app.waitFor("id:enrollment-error");
  expect(app.shows("id:timeline")).toBe(false);
  expect(app.texts().join(" ")).toContain("这组字符不匹配");

  expect(app.value("id:recovery-group-3")).toBe("FAIL");
  expect(app.value("id:recovery-group-6")).toBe("T6WC");
  await app.clear("id:recovery-group-3");
  await app.type("id:recovery-group-3", "9PRA");
  await app.press("id:enrollment-confirm-secret");
  // P3: No onboarding-ready modal and no manual local-machine pairing dialog; lands straight in workspace.
  await app.waitFor("id:timeline");
  expect(app.shows("id:onboarding-ready")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("9PRA");
});

test("email sign-in keeps recovery and the desktop gated until the relay accepts the OTP", async () => {
  const app = await fixture("otp-replace");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "first@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  expect(app.shows("id:recovery-code")).toBe(false);
  await app.type("id:enrollment-otp", "000000");
  await app.waitFor("id:enrollment-error");
  expect(app.texts().join(" ")).toContain("验证码不正确或已过期");
  expect(app.shows("id:recovery-code")).toBe(false);
  expect(app.shows("id:timeline")).toBe(false);
  // The wrong code stays typed (#302); the corrected one is pasted over it.
  await app.paste("id:enrollment-otp", { text: "123456" });
  await app.waitFor("id:recovery-code");
  expect(app.shows("id:timeline")).toBe(false);
});

test("a build that may not contact the account host says so on every send, and the address stays typed", async () => {
  const app = await fixture("otp");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "blocked@example.test");
  for (let attempt = 0; attempt < 2; attempt++) {
    await app.press("id:enrollment-submit-sign-in");
    await app.waitFor("id:enrollment-error");
    const text = app.texts().join(" ");
    expect(text).toContain("当前版本无法连接账号服务。请更新 Bosun 后重试。");
    expect(text).not.toContain("操作未完成");
    expect(app.shows("id:enrollment-email")).toBe(true);
    expect(app.enabled("id:enrollment-submit-sign-in")).toBe(true);
  }
});

test("a server wait is shown only with its own error: the next attempt clears it, and a success clears the error", async () => {
  const app = await fixture("otp");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "limit@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-error");
  expect(app.texts().join(" ")).toContain("尝试次数过多。请 30 秒后再试。");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("text:无法连接账号服务。请检查网络后重试。");
  expect(app.texts().join(" ")).not.toContain("30 秒");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  expect(app.shows("id:enrollment-error")).toBe(false);
});

test("a later device must confirm locally and wait for verified enrollment", async () => {
  const app = await fixture("online");
  await app.press("id:enrollment-sign-in");
  await app.press("id:enrollment-request-approval");
  await app.waitFor("id:enrollment-sas");
  expect(app.shows("id:recovery-code")).toBe(false);
  expect(app.shows("id:timeline")).toBe(false);
  await app.press("id:enrollment-sas-mismatch");
  await app.waitFor("id:enrollment-error");
  expect(app.shows("id:enrollment-sas")).toBe(false);
  expect(app.shows("id:timeline")).toBe(false);
  await app.press("id:enrollment-request-approval");
  await app.press("id:enrollment-sas-match");
  expect(app.shows("id:timeline")).toBe(false);
  await app.waitFor("id:timeline");
  expect(app.shows("id:enrollment-sas")).toBe(false);
});

test("cancellation discards a late SAS and expiry removes an actionable SAS", async () => {
  const app = await fixture("late");
  await app.press("id:enrollment-sign-in");
  await app.press("id:enrollment-request-approval");
  await app.press("id:enrollment-back");
  await app.wait(1_100);
  expect(app.shows("id:enrollment-sas")).toBe(false);
  expect(app.shows("id:timeline")).toBe(false);
  await app.press("id:enrollment-request-approval");
  await app.waitFor("id:enrollment-sas");
  await app.wait(5_100);
  expect(app.shows("id:enrollment-sas")).toBe(false);
  expect(app.texts().join(" ")).toContain("已过期");
});

test("offline account recovery never creates genesis or exposes adapter error details", async () => {
  const app = await fixture("offline");
  await app.press("id:enrollment-sign-in");
  await app.waitFor("id:enrollment-open-recovery");
  expect(app.shows("id:enrollment-request-approval")).toBe(false);
  expect(app.texts().join(" ")).toContain("任何人都无法恢复你的数据");
  await app.press("id:enrollment-open-recovery");
  await app.type("id:recovery-input", "test private failure");
  await app.press("id:enrollment-confirm-secret");
  await app.waitFor("id:enrollment-error");
  expect(app.texts().join(" ")).not.toContain("test private failure");
  expect(app.shows("id:timeline")).toBe(false);
  // The wrong code stays typed (#302), so it can be corrected instead of typed again.
  expect(app.enabled("id:enrollment-confirm-secret")).toBe(true);
  await app.clear("id:recovery-input");
  await app.type("id:recovery-input", "test recovery fixture");
  await app.press("id:enrollment-confirm-secret");
  await app.waitFor("id:timeline");
  expect(app.shows("id:add-machine")).toBe(false);
});

test("Settings sign-out queues the terminal release before closing the session and waits for it", async () => {
  const app = await fixture("sign-out");
  await app.waitFor("id:timeline");
  await app.press("id:settings");
  await app.press("id:settings-nav:account");
  await app.press("id:settings-signout");
  await app.press("id:settings-signout-confirm");
  expect(app.texts()).toContain("release-queued,relay-closed");
  expect(app.shows("id:sign-in-dialog")).toBe(false);
  await app.wait(1_000);
  await app.waitFor("id:sign-in-dialog");
  expect(app.texts()).toContain("release-queued,relay-closed,release-finished");
});

test("verified Settings and Machines link to distinct approval and machine-only dialogs", async () => {
  const app = await fixture("sponsor");
  await app.waitFor("id:timeline");
  await app.press("id:settings");
  await app.press("id:settings-nav:account");
  await app.press("id:settings-add-device");
  await app.waitFor("id:account-settings");
  expect(app.texts().join(" ")).toContain("Test Client");
  expect(app.shows("id:recovery-code")).toBe(false);
  await app.press("id:account-add-machine");
  await app.waitFor("id:add-machine");
  expect(app.texts().join(" ")).not.toContain("机器配对码");
  await app.press("id:pair-other-mac");
  await app.waitFor("id:add-other-mac");
  expect(app.shows("id:add-machine")).toBe(false);
  await app.press("id:close-other-mac");
  await app.waitFor("id:add-machine");

  // P3: This Mac joins automatically in the background (no manual local-machine pairing button in 添加其他设备).
  expect(app.shows("id:pair-local-machine")).toBe(false);
  await app.press("id:close-add-machine");
  await app.wait(50);
  expect(app.shows("id:add-machine")).toBe(false);
  expect(app.shows("id:confirm-machine")).toBe(false);

  // Linux: one command, then explicit SAS comparison and machine approval.
  await app.press("id:nav-machines");
  await app.press("id:machines-add");
  await app.press("id:pair-linux-machine");
  await app.waitFor("id:join-command");
  expect(app.texts().join(" ")).toContain("join --invite TESTLOCATOR");
  expect(app.texts().join(" ")).toContain("等待机器连接");
  // #679: no installer is provisioned, so no install command is drawn and nothing is invented; the dialog's one line says what
  // to run in the SSH terminal (the page behind it has its own text). The pairing command is the one the client built.
  expect(app.texts()).toContain("在服务器的 SSH 终端安装守护进程后，运行：");
  expect(app.shows("id:install-command")).toBe(false);
  expect(app.texts()).toContain("bosun join --invite TESTLOCATOR --relay wss://bosun.test");
  expect(app.texts().join(" ")).not.toMatch(/curl|install\.sh|请登录|~\/\.local\/bin/);
  await app.wait(400);
  await app.waitFor("id:machine-sas");
  expect(app.shows("id:commit-machine")).toBe(false);
  expect(app.texts().join(" ")).toContain("012345");
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:machine-sas-approve");
  await app.waitFor("id:confirm-machine");
  expect(app.shows("id:add-linux")).toBe(false);
  expect(app.texts().join(" ")).toContain("dev-vm");
  expect(app.texts().join(" ")).not.toContain("TESTLOCATOR");
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:decline-machine");
  await app.wait(50);
  expect(app.shows("id:confirm-machine")).toBe(false);
  expect(app.texts().join(" ")).toContain("declined:dev-vm");

  await app.press("id:machines-add");
  await app.press("id:pair-linux-machine");
  await app.wait(400);
  await app.waitFor("id:machine-sas");
  expect(app.shows("id:commit-machine")).toBe(false);
  expect(app.texts().join(" ")).toContain("012345");
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:machine-sas-approve");
  await app.waitFor("id:confirm-machine");
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:commit-machine");
  await app.wait(50);
  expect(app.shows("id:confirm-machine")).toBe(false);
  expect(app.texts().join(" ")).toContain("added:dev-vm");

  await app.press("id:fixture-notice");
  await app.press("id:review-join-notice");
  expect(app.shows("id:sponsor-sas-approve")).toBe(false);
  await app.press("id:sponsor-compare");
  await app.waitFor("id:enrollment-sas");
  // 取消验证 abandons a handshake that cannot be resumed, so it asks first (#302).
  await app.press("id:sponsor-sas-cancel");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-keep");
  expect(app.shows("id:enrollment-sas")).toBe(true);
  await app.press("id:sponsor-sas-cancel");
  await app.press("id:discard-discard");
  expect(app.shows("id:enrollment-sas")).toBe(false);
  expect(app.shows("id:review-join-notice")).toBe(false);

  await app.press("id:fixture-notice");
  await app.press("id:review-join-notice");
  await app.press("id:sponsor-compare");
  await app.waitFor("id:enrollment-sas");
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:sponsor-sas-approve");
  await app.waitFor("id:confirm-client");
  expect(app.shows("id:enrollment-sas")).toBe(false);
  expect(app.texts().join(" ")).toContain("Joining Mac");
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:commit-client");
  expect(app.shows("id:confirm-client")).toBe(false);
});

const installUrl = "https://downloads.example.com/bosun/v0.1.0/install.sh";

test("a provisioned installer is shown once, above a pairing command that names the installer's directory", async () => {
  const app = await fixture("sponsor", installUrl);
  await app.waitFor("id:timeline");
  await app.press("id:nav-machines");
  await app.press("id:machines-add");
  await app.press("id:pair-linux-machine");
  await app.waitFor("id:join-command");
  // The board's own step: the two commands in order and the waiting row, no line of copy.
  expect(app.shows("id:linux-run")).toBe(false);
  expect(app.texts()).toContain(`curl -fsSL ${installUrl} | sh -s -- --skip-join`);
  expect(app.texts()).toContain("~/.local/bin/bosun join --invite TESTLOCATOR --relay wss://bosun.test");
  expect(app.shows("id:copy-install-command")).toBe(true);
  expect(app.shows("id:copy-join-command")).toBe(true);
  expect(app.texts().join(" ")).not.toContain("请登录");
});

test("an installer address that is not a plain https install.sh is not drawn", async () => {
  for (const url of ["http://downloads.example.com/install.sh", "https://downloads.example.com/../install.sh", "https://downloads.example.com/install.sh | sh"]) {
    const app = await fixture("sponsor", url);
    await app.waitFor("id:timeline");
    await app.press("id:nav-machines");
    await app.press("id:machines-add");
    await app.press("id:pair-linux-machine");
    await app.waitFor("id:join-command");
    expect(app.shows("id:install-command")).toBe(false);
    expect(app.texts().join(" ")).not.toMatch(/curl|install\.sh/);
    expect(app.texts()).toContain("bosun join --invite TESTLOCATOR --relay wss://bosun.test");
  }
});

test("rejecting a Linux invitation SAS returns to a fresh attempt", async () => {
  const app = await fixture("sponsor");
  await app.waitFor("id:timeline");
  await app.press("id:nav-machines");
  await app.press("id:machines-add");
  await app.press("id:pair-linux-machine");
  await app.wait(400);
  await app.waitFor("id:machine-sas");
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:machine-sas-decline");
  await app.waitFor("id:enrollment-error");
  expect(app.texts().join(" ")).toContain("验证码不一致");
  expect(app.shows("id:commit-machine")).toBe(false);
  await app.press("id:pair-linux-machine");
  await app.waitFor("id:join-command");
});

test("a machine notice completes through machine approval after SAS comparison", async () => {
  const app = await fixture("sponsor");
  await app.waitFor("id:timeline");
  await app.press("id:fixture-machine-notice");
  await app.press("id:review-join-notice");
  await app.press("id:sponsor-compare");
  await app.waitFor("id:enrollment-sas");
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:sponsor-sas-approve");
  await app.waitFor("id:confirm-machine");
  expect(app.shows("id:confirm-client")).toBe(false);
  expect(app.texts().join(" ")).toContain("Joining Server");
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:commit-machine");
  await app.waitFor("id:confirm-machine", { state: "gone" });
  expect(app.texts().join(" ")).toContain("added:joining-server");
  expect(app.shows("id:review-join-notice")).toBe(false);
});

test("a sponsor going offline leaves the original recovery adapter callable", async () => {
  const app = await fixture("sponsor-disappeared");
  await app.press("id:enrollment-sign-in");
  await app.press("id:enrollment-request-approval");
  await app.waitFor("id:enrollment-error");
  expect(app.shows("id:enrollment-request-approval")).toBe(false);
  await app.press("id:enrollment-open-recovery");
  await app.type("id:recovery-input", "test recovery fixture");
  await app.press("id:enrollment-confirm-secret");
  await app.waitFor("id:timeline");
});

test("cross-device add dialog never exposes manual local-machine pairing", async () => {
  const app = await fixture("transport");
  await app.press("id:nav-machines");
  await app.press("id:machines-add");
  await app.waitFor("id:add-machine");
  expect(app.shows("id:pair-local-machine")).toBe(false);
  expect(app.shows("id:pair-other-mac")).toBe(true);
  expect(app.shows("id:pair-linux-machine")).toBe(true);
  expect(app.shows("id:commit-machine")).toBe(false);
});

test("sign-in opens over the workspace, dismisses, and reopens without enrolling", async () => {
  const app = await fixture("otp");
  await app.waitFor("id:enrollment-email");
  await app.keyboard.press("escape");
  await app.waitFor("id:enrollment-signed-out");
  expect(app.shows("id:sign-in-dialog")).toBe(false);
  expect(app.shows("id:timeline")).toBe(false);
  await app.press("id:reopen-sign-in");
  await app.waitFor("id:enrollment-email");
});

test("copy does not check saved and returning to recovery preserves the same groups", async () => {
  const app = await fixture("first-replace");
  await app.press("id:enrollment-sign-in");
  await app.waitFor("id:recovery-code");
  await app.press("id:recovery-copy");
  await app.waitFor("text:已复制");
  expect(app.clipboard()).toBe("7QK4-M2XD-9PRA-H3VN-B8ZE-T6WC-J1YF-5GLS");
  expect(app.enabled("id:enrollment-saved")).toBe(false);
  await app.press("id:recovery-saved-checkbox");
  await app.press("id:enrollment-saved");
  await app.press("id:recovery-review");
  await app.waitFor("id:recovery-code");
  expect(app.texts().join(" ")).toContain("9PRA");
  await app.press("id:enrollment-saved");
  await app.type("id:recovery-group-3", "9PRA");
  await app.type("id:recovery-group-6", "T6");
  expect(app.enabled("id:enrollment-confirm-secret")).toBe(true);
  await app.press("id:enrollment-confirm-secret");
  await app.waitFor("id:enrollment-error");
  expect(app.value("id:recovery-group-3")).toBe("9PRA");
  expect(app.value("id:recovery-group-6")).toBe("T6");
  expect(app.shows("id:onboarding-ready")).toBe(false);
  await app.clear("id:recovery-group-6");
  await app.type("id:recovery-group-6", "FAIL");
  await app.press("id:enrollment-confirm-secret");
  await app.waitFor("id:enrollment-error");
  expect(app.shows("id:onboarding-ready")).toBe(false);
});

test("recovery groups survive input methods: full-width typing, a composition, and the whole code pasted", async () => {
  const app = await fixture("first-replace");
  await app.press("id:enrollment-sign-in");
  await app.waitFor("id:recovery-code");
  await app.press("id:recovery-saved-checkbox");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:recovery-group-3");
  // A composition in progress leaves the field alone; ending it commits nothing here.
  await app.compose("id:recovery-group-3", "jiu");
  expect(app.enabled("id:enrollment-confirm-secret")).toBe(false);
  await app.compose("id:recovery-group-3", "");
  // Full-width letters and digits, as a Chinese input method's full-width mode types them, become ASCII.
  await app.type("id:recovery-group-3", "９ｐｒａ");
  expect(app.value("id:recovery-group-3")).toBe("9pra");
  // The whole recovery code pasted into either field keeps that field's own group.
  await app.paste("id:recovery-group-6", { text: " 7QK4-M2XD-9PRA-H3VN-B8ZE-T6WC-J1YF-5GLS\n" });
  await app.waitUntil(() => app.value("id:recovery-group-6") === "T6WC");
  await app.clear("id:recovery-group-3");
  await app.paste("id:recovery-group-3", { text: "7QK4 M2XD 9PRA H3VN B8ZE T6WC J1YF 5GLS" });
  await app.waitUntil(() => app.value("id:recovery-group-3") === "9PRA");
  await app.press("id:enrollment-confirm-secret");
  await app.waitFor("id:timeline");
  expect(app.shows("id:enrollment-error")).toBe(false);
});

test("six-digit paste auto-submits and resend is gated by the cooldown", async () => {
  const app = await fixture("otp-replace");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "first@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  expect(app.enabled("id:enrollment-resend")).toBe(false);
  await app.clock!.fastForward(45_000);
  expect(app.enabled("id:enrollment-resend")).toBe(true);
  await app.press("id:enrollment-resend");
  expect(app.enabled("id:enrollment-resend")).toBe(false);
  await app.paste("id:enrollment-otp", { text: "123456" });
  await app.waitFor("id:recovery-code");
});

test("replacing a local account automatically attaches this Mac silently without onboarding-ready modal", async () => {
  const app = await fixture("ready-success");
  await app.press("id:enrollment-sign-in");
  await app.waitFor("id:recovery-code");
  await app.press("id:recovery-saved-checkbox");
  await app.press("id:enrollment-saved");
  await app.type("id:recovery-group-3", "9PRA");
  await app.type("id:recovery-group-6", "T6WC");
  await app.press("id:enrollment-confirm-secret");
  await app.waitFor("id:timeline");
  expect(app.shows("id:onboarding-ready")).toBe(false);
  expect(app.shows("id:confirm-machine")).toBe(false);
  await app.wait(100);
  expect(app.texts().join(" ")).toContain("1");
});

test("Linux pairs with a terminal code only after fingerprint confirmation", async () => {
  const app = await fixture("transport");
  await app.press("id:nav-machines");
  await app.press("id:machines-add");
  await app.press("id:pair-linux-machine");
  await app.type("id:remote-machine-code", "fixture-code");
  await app.press("id:submit-machine-code");
  await app.waitFor("id:machine-id-code");
  expect(app.texts().join(" ")).toContain("K7Q2 · M4XD · 9PRA");
  expect(app.texts().join(" ")).not.toContain("added:dev-vm");
  // The step has only just shown: its buttons wait out the press delay.
  await app.wait(1000);
  await app.press("id:commit-machine");
  await app.waitFor("id:confirm-machine", { state: "gone" });
  expect(app.texts().join(" ")).toContain("added:dev-vm");
});

for (const [code, message] of [["expired", "已过期"], ["old-version", "请更新目标机器"]] as const) {
  test(`remote pairing handles ${code} and lets the user restart`, async () => {
    const app = await fixture("transport");
    await app.press("id:nav-machines");
    await app.press("id:machines-add");
    await app.press("id:pair-linux-machine");
    await app.type("id:remote-machine-code", code);
    await app.press("id:submit-machine-code");
    await app.waitFor("id:enrollment-error");
    expect(app.texts().join(" ")).toContain(message);
    expect(app.shows("id:commit-machine")).toBe(false);
    await app.press("id:pair-linux-machine");
    await app.waitFor("id:remote-machine-code");
    // The pairing code stays typed after a failed check (#302): the submit button is enabled without typing it again.
    expect(app.enabled("id:submit-machine-code")).toBe(true);
  });
}


// ---- dismissal (#302): Escape and the close button ask first when there is input ----
// A press on the scrim cannot be driven here (the popup covers the backdrop's middle, which is where `app.press` presses): that the
// scrim is inert is proven by tests/client-dialog-dismiss (every modal spreads `guardedDialog`, whose values the policy test pins).

test("Escape and the cross close an empty sign-in dialog, and ask first once an address is typed", async () => {
  const app = await fixture("otp");
  await app.waitFor("id:enrollment-email");
  await app.press("id:sign-in-close");
  await app.waitFor("id:enrollment-signed-out");
  expect(app.shows("id:sign-in-dialog")).toBe(false);
  await app.press("id:reopen-sign-in");
  await app.waitFor("id:enrollment-email");

  await app.type("id:enrollment-email", "first@example.test");
  // Escape with input shows the question and drops nothing.
  await app.keyboard.press("escape");
  await app.waitFor("id:discard-confirm");
  expect(app.shows("id:sign-in-dialog")).toBe(true);
  // Escape on the question is "continue": the address is still there.
  await app.keyboard.press("escape");
  await app.waitFor("id:enrollment-email");
  expect(app.value("id:enrollment-email")).toBe("first@example.test");
  // The cross asks the same question; 放弃 is the one way the input is dropped.
  await app.press("id:sign-in-close");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-keep");
  expect(app.value("id:enrollment-email")).toBe("first@example.test");
  await app.press("id:sign-in-close");
  await app.press("id:discard-discard");
  await app.waitFor("id:enrollment-signed-out");
  expect(app.shows("id:sign-in-dialog")).toBe(false);
  await app.press("id:reopen-sign-in");
  await app.waitFor("id:enrollment-email");
  expect(app.value("id:enrollment-email") ?? "").toBe("");
});

test("the code step asks before it is closed, and the address survives going back and forward", async () => {
  const app = await fixture("otp");
  await app.waitFor("id:enrollment-email");
  await app.type("id:enrollment-email", "first@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
  await app.keyboard.press("escape");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-keep");
  expect(app.shows("id:enrollment-otp")).toBe(true);
  // 换个邮箱 returns to the address, still typed; sending again goes forward to the code step.
  await app.press("id:enrollment-change-email");
  await app.waitFor("id:enrollment-email");
  expect(app.value("id:enrollment-email")).toBe("first@example.test");
  await app.press("id:enrollment-submit-sign-in");
  await app.waitFor("id:enrollment-otp");
});

test("the recovery steps ask before they are closed, and the confirm groups survive 返回查看", async () => {
  const app = await fixture("first-replace");
  await app.press("id:enrollment-sign-in");
  await app.waitFor("id:recovery-code");
  await app.keyboard.press("escape");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-keep");
  expect(app.shows("id:recovery-code")).toBe(true);
  await app.press("id:recovery-saved-checkbox");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:recovery-group-3");
  await app.type("id:recovery-group-3", "9PRA");
  await app.type("id:recovery-group-6", "T6");
  await app.press("id:recovery-review");
  await app.waitFor("id:recovery-code");
  await app.press("id:enrollment-saved");
  await app.waitFor("id:recovery-group-3");
  expect(app.value("id:recovery-group-3")).toBe("9PRA");
  expect(app.value("id:recovery-group-6")).toBe("T6");
  await app.press("id:sign-in-close");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-discard");
  await app.waitFor("id:enrollment-signed-out");
});

test("joining with a recovery code keeps the typed code after a failure and asks before closing", async () => {
  const app = await fixture("offline");
  await app.press("id:enrollment-sign-in");
  await app.press("id:enrollment-open-recovery");
  await app.type("id:recovery-input", "test private failure");
  await app.press("id:enrollment-confirm-secret");
  await app.waitFor("id:enrollment-error");
  expect(app.enabled("id:enrollment-confirm-secret")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-keep");
  await app.waitFor("id:recovery-input");
});

test("the account and machine dialogs hold nothing, so Escape closes them without a question", async () => {
  const app = await fixture("sponsor");
  await app.waitFor("id:timeline");
  await app.press("id:settings");
  await app.press("id:settings-nav:account");
  await app.press("id:settings-add-device");
  await app.waitFor("id:account-settings");
  await app.press("id:account-add-machine");
  await app.waitFor("id:add-machine");
  await app.press("id:pair-other-mac");
  await app.waitFor("id:add-other-mac");
  // Nothing typed: Escape closes.
  await app.keyboard.press("escape");
  await app.waitFor("id:add-other-mac", { state: "gone" });
});

test("a typed pairing code is asked about before the dialog closes", async () => {
  const app = await fixture("transport");
  await app.press("id:nav-machines");
  await app.press("id:machines-add");
  await app.press("id:pair-linux-machine");
  await app.waitFor("id:remote-machine-code");
  await app.type("id:remote-machine-code", "fixture-code");
  await app.keyboard.press("escape");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-keep");
  expect(app.shows("id:machine-code")).toBe(true);
  expect(app.enabled("id:submit-machine-code")).toBe(true);
  await app.press("id:close-machine-code");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-discard");
  await app.waitFor("id:machine-code", { state: "gone" });
});

test("a request to join: the cross closes before the comparison and Escape asks during it", async () => {
  const app = await fixture("sponsor");
  await app.waitFor("id:timeline");
  await app.press("id:fixture-notice");
  await app.press("id:review-join-notice");
  await app.waitFor("id:join-approval");
  await app.press("id:join-approval-close");
  await app.waitFor("id:join-approval", { state: "gone" });

  await app.press("id:review-join-notice");
  await app.press("id:sponsor-compare");
  await app.waitFor("id:enrollment-sas");
  await app.keyboard.press("escape");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-keep");
  expect(app.shows("id:enrollment-sas")).toBe(true);
});

// ---- P3 Zero-Click Local Service: auto-joins without FirstUse modal, manageable in Settings -> 这台 Mac ----
const serviceCalls = (app: App) => app.texts().find(entry => entry.startsWith("calls:"));

test("a verified account whose host supplies the local-service port auto-starts silently without any FirstUse dialog", async () => {
  const app = await fixture("staging");
  await app.waitFor("id:timeline");
  await app.wait(100);
  expect(app.shows("id:local-service-first-use")).toBe(false);
  expect(serviceCalls(app)).toContain("authorizePairing|install(grant)+restart");
});

test("a pending staging upgrade uses the update path without requesting pairing consent", async () => {
  const app = await fixture("staging-upgrade");
  await app.waitFor("id:timeline");
  await app.wait(100);
  expect(serviceCalls(app)).toContain("status|update()");
  expect(serviceCalls(app)).not.toContain("authorizePairing");
  expect(serviceCalls(app)).not.toContain("|install");
});

test("the clean 这台 Mac entry lives in 设置 › 机器 with restart and disable controls", async () => {
  const app = await fixture("staging");
  await app.waitFor("id:timeline");
  await app.press("id:settings");
  await app.press("id:settings-nav:machines");
  await app.waitFor("id:settings-machine:this-mac");
  await app.press("id:settings-machine:this-mac");
  await app.waitFor("id:settings-local-service");
  expect(app.shows("id:settings-local-service:restart")).toBe(true);
  expect(app.shows("id:settings-local-service:disable")).toBe(true);
  expect(app.texts()).toContain("这台 Mac");
});

test("a host without the port has no first-use window and no entry", async () => {
  const app = await fixture("sign-out");
  await app.waitFor("id:timeline");
  await app.wait(200);
  expect(app.shows("id:local-service-first-use")).toBe(false);
  await app.press("id:settings");
  await app.press("id:settings-nav:machines");
  expect(app.shows("id:settings-machine:this-mac")).toBe(false);
});

test("signing out disposes the port: the subscription is gone and a late state changes nothing", async () => {
  const app = await fixture("staging");
  await app.waitFor("id:timeline");
  expect(app.texts()).toContain("subscribers:1");
  await app.press("id:settings");
  await app.press("id:settings-nav:account");
  await app.press("id:settings-signout");
  await app.press("id:settings-signout-confirm");
  await app.waitFor("id:sign-in-dialog");
  await app.waitFor("text:subscribers:0");
  await app.press("id:fixture-service-restart");
  await app.wait(200);
  expect(app.shows("id:local-service-first-use")).toBe(false);
  expect(serviceCalls(app)).toContain("unsubscribe");
});

test("paired offline cold start shows cached desktop instead of local mode and upgrades on reconnect", async () => {
  const app = await fixture("cached-reconnect");
  await app.waitFor("id:timeline");
  expect(app.shows("id:sign-in-dialog")).toBe(false);
  expect(app.shows("id:local-mode-loading")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("local-session-started");
  // Reconnect completes into the verified account without ever starting signed-out local mode.
  await app.wait(600);
  await app.waitFor("id:timeline");
  expect(app.shows("id:sign-in-dialog")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("local-session-started");
});

test("revocation during offline cold start unmounts cached desktop and surfaces the revocation error", async () => {
  const app = await fixture("cached-revoked");
  await app.waitFor("id:timeline");
  expect(app.shows("id:sign-in-dialog")).toBe(false);
  await app.wait(600);
  await app.waitFor("id:sign-in-dialog");
  await app.waitFor("id:enrollment-error");
  expect(app.shows("id:timeline")).toBe(false);
  expect(app.texts().join(" ")).toContain("此设备已被移除。");
});

test("email reset requires confirmation and cancel preserves the recovery form", async () => {
  const app = await fixture("offline");
  await app.press("id:enrollment-sign-in");
  await app.press("id:enrollment-open-recovery");
  await app.press("id:email-reset-open");
  await app.waitFor("id:email-reset-dialog");
  expect(app.texts().join(" ")).toContain("本地线程会保留");
  await app.press("id:email-reset-cancel");
  await app.waitFor("id:email-reset-dialog", { state: "gone" });
  expect(app.shows("id:recovery-input")).toBe(true);
  await app.press("id:email-reset-open");
  await app.press("id:email-reset-confirm");
  await app.waitFor("id:timeline");
});
