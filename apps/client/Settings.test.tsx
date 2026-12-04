import { expect, open, test } from "nsh/test";

// Wording that says a control or value is not connected. None of it may ship on a settings page.
const unwired = /未提供|尚未|未接入|未知|暂不|不可用/;

test("full settings navigation searches machines and keeps the close action", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.waitFor("id:settings-nav:machines");
  await app.type("id:settings-search", "dev-vm");
  expect(app.shows("id:settings-nav:chat")).toBe(false);
  await app.press("id:settings-machine:dev-vm");
  await app.waitFor("id:settings-machine-page");
  expect(app.texts().join("\n")).not.toMatch(unwired);
  await app.press("id:chat-settings-close");
  await app.waitFor("id:settings-closed");
});

test("search lists only matching pages, hides a group heading with nothing under it, and says so when nothing matches", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.waitFor("id:settings-nav:machines");
  // 机器 matches: its group (执行) stays, 账号 has nothing left and loses its heading.
  await app.type("id:settings-search", "机器");
  expect(app.shows("id:settings-nav:machines")).toBe(true);
  expect(app.shows("id:settings-nav:account")).toBe(false);
  expect(app.shows("id:settings-group:1")).toBe(true);
  expect(app.shows("id:settings-group:2")).toBe(false);
  expect(app.shows("id:settings-search-empty")).toBe(false);
  await app.type("id:settings-search", "zzz");
  await app.waitFor("id:settings-search-empty");
  expect(app.shows("id:settings-group:1")).toBe(false);
  expect(app.shows("id:settings-group:2")).toBe(false);
  expect(app.shows("text:没有匹配的设置")).toBe(true);
});

test("search finds 关于, which sits under the list and not in a group", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.waitFor("id:settings-nav:machines");
  await app.type("id:settings-search", "关于");
  expect(app.shows("id:settings-nav:about")).toBe(true);
  expect(app.shows("id:settings-nav:chat")).toBe(false);
  expect(app.shows("id:settings-search-empty")).toBe(false);
});

test("sidebar follows the board: groups, machine sub-list and 权限 only when its page is supplied", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { page: "machines" } } });
  await app.waitFor("id:settings-machine:mac-mini");
  const nav = app.texts().join("\n");
  for (const label of ["执行", "账号", "通用", "外观", "通知与锁屏", "聊天", "机器", "项目", "运行时", "账号与设备", "隐私与加密", "从 T3 导入", "关于"]) {
    expect(nav).toContain(label);
  }
  expect(app.shows("id:settings-nav:permissions")).toBe(false);
  expect(app.shows("id:settings-machine:dev-vm")).toBe(true);
  expect(app.shows("id:settings-reset")).toBe(false);
  // The machine sub-list belongs to the 机器 page only.
  await app.press("id:settings-nav:chat");
  expect(app.shows("id:settings-machine:dev-vm")).toBe(false);
  expect(app.shows("id:settings-reset")).toBe(true);
});

test("权限 appears under 执行 only when the host supplies its page", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { permissions: "host" } } });
  await app.waitFor("id:settings-nav:permissions");
  await app.press("id:settings-nav:permissions");
  await app.waitFor("id:settings-permissions-page");
});

test("chat page shows every wired section, row copy and option without unwired switches", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.waitFor("id:chat-setting:sendShortcut");
  const text = app.texts().join("\n");
  for (const copy of ["输入框", "发送快捷键", "跨设备同步草稿", "回复生成中再发消息", "活动", "屏幕阅读器", "↵ 发送，⇧↵ 换行",
    "引用了子任务产生的 diff 或输出时，消息默认发给谁。",
    "隐藏成功的调用时仍保留失败项；专注模式只显示最终回答。审批、提问、子任务卡片和错误始终显示。",
    "每条回复下方显示机器和运行时，比如「Mac mini · Claude Code」。",
    "播报当前线程的开始、等你处理和结束。「状态和消息」还会读出最后一条回复。", "达到用量上限时"]) expect(text).toContain(copy);
  // Dead/unwired switches (richInput and $ showSkills) must never appear in Settings.
  expect(text).not.toContain("富文本输入框");
  expect(text).not.toContain("在 / 菜单中显示技能");
  expect(text).not.toContain("输入 $ 时始终显示技能");
  expect(app.shows("id:chat-setting:richInput")).toBe(false);
  expect(app.shows("id:chat-setting:showSkills")).toBe(false);
  await app.press("id:chat-setting:announceReplies");
  for (const option of ["status", "messages", "off"]) expect(app.shows(`id:chat-setting:announceReplies:${option}`)).toBe(true);
  await app.press("id:chat-setting:announceReplies:messages");
  await app.waitFor("id:chat-setting:announceReplies >> text:状态和消息");
  await app.press("id:chat-setting:showToolCalls");
  for (const option of ["all", "failures", "focus"]) expect(app.shows(`id:chat-setting:showToolCalls:${option}`)).toBe(true);
});

test("chat controls reset committed preferences and omit dead richInput/showSkills switches", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.waitFor("id:chat-setting:sendShortcut");
  expect(app.shows("id:chat-setting:richInput")).toBe(false);
  expect(app.shows("id:chat-setting:showSkills")).toBe(false);
  expect(app.shows("id:chat-advanced")).toBe(false);
  await app.press("id:chat-setting:sendShortcut");
  await app.press("id:chat-setting:sendShortcut:command_enter");
  await app.press("id:chat-setting:showToolCalls");
  await app.press("id:chat-setting:showToolCalls:focus");
  await app.press("id:settings-reset");
  await app.waitFor("id:chat-setting:sendShortcut >> text:Enter 发送");
  await app.waitFor("id:chat-setting:showToolCalls >> text:全部显示");
});

test("恢复默认 also restores 达到用量上限时", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.waitFor("id:chat-setting:sendShortcut");
  await app.scroll("id:chat-settings-scroll", 900);
  const stored = () => JSON.parse(app.storage()["bosun.settings.chat.usageLimit"] ?? "{}");
  await app.press("id:limit-setting:remind");
  await app.waitUntil(() => stored().remind === true);
  await app.press("id:limit-setting:auto");
  await app.waitUntil(() => stored().onLimit === "auto");
  await app.press("id:settings-reset");
  await app.waitUntil(() => stored().remind === false && stored().onLimit === "ask");
});

test("without account facts the page shows no placeholder and no dead control", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", {
    platform: "macos", width: 1440, height: 1000, host: { params: { unavailable: "1" } },
  });
  await app.press("id:settings-nav:account");
  await app.waitFor("id:settings-account-page");
  expect(app.texts().join("\n")).not.toMatch(unwired);
  expect(app.shows("id:settings-device:demo-linux")).toBe(false);
  expect(app.shows("id:settings-recovery-test")).toBe(false);
  expect(app.shows("id:settings-signout")).toBe(false);
});

test("every settings page is free of placeholder wording", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  for (const section of ["general", "appearance", "notifications", "chat", "machines", "projects", "runtimes", "account", "privacy", "import", "about"]) {
    await app.press(`id:settings-nav:${section}`);
    await app.wait(100);
    expect(app.texts().join("\n")).not.toMatch(unwired);
  }
});

test("account page shows the verified facts and wires its actions", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.press("id:settings-nav:account");
  await app.waitFor("id:settings-device:demo-linux");
  expect(app.texts().join("\n")).toContain("us***@example.test");
  expect(app.shows("id:settings-relay-state")).toBe(true);
  expect(app.texts()).toContain("已于 11 月 25 日确认保存");
  // 移除设备 appears only where this client can sign a revocation.
  await app.press("id:settings-device-menu:demo-linux");
  expect(app.shows("id:settings-device-remove:demo-linux")).toBe(false);
  await app.press("id:settings-device-rename:demo-linux");
  await app.type("id:settings-rename-input", "-two");
  await app.press("id:settings-rename-save");
  await app.waitFor("id:settings-device:demo-linux >> text:demo-linux-two");
  await app.press("id:settings-device-menu:demo-linux");
  await app.press("id:settings-device-security:demo-linux");
  await app.waitFor("id:settings-security-code");
  expect(app.texts().join("\n")).toContain("1A2B 3C4D 5E6F 7A8B");
  await app.press("id:settings-security-close");
  await app.press("id:settings-recovery-test");
  await app.type("id:settings-recovery-input", "wrong");
  await app.press("id:settings-recovery-submit");
  await app.waitFor("id:settings-recovery-mismatch");
  // A typed code is input: 取消 asks before dropping it (#302).
  await app.press("id:settings-recovery-cancel");
  await app.press("id:discard-discard");
  await app.press("id:settings-recovery-test");
  await app.type("id:settings-recovery-input", "GOOD-CODE");
  await app.press("id:settings-recovery-submit");
  await app.waitFor("id:settings-recovery-ok");
  await app.press("id:settings-recovery-close");
  await app.press("id:settings-add-device");
  await app.waitFor("id:settings-add-requested");
  await app.press("id:settings-signout");
  await app.press("id:settings-signout-confirm");
  await app.waitFor("id:settings-signed-out");
});

test("two machines with no name keep their own labels on the account page instead of one shared 另一台机器", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { unnamed: "1" } } });
  await app.press("id:settings-nav:account");
  await app.waitFor("id:settings-device:m1");
  expect(app.shows("id:settings-device:m1 >> text:机器 ab12")).toBe(true);
  expect(app.shows("id:settings-device:m2 >> text:机器 cd34")).toBe(true);
  expect(app.shows("id:settings-device:m1 >> text:另一台机器")).toBe(false);
  expect(app.shows("id:settings-device:m2 >> text:另一台机器")).toBe(false);
});

test("renaming a device the account calls by the stand-in word starts empty, and an empty or unchanged name saves nothing", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { placeholder: "1" } } });
  await app.press("id:settings-nav:account");
  await app.waitFor("id:settings-device:demo-linux");
  await app.press("id:settings-device-menu:demo-linux");
  await app.press("id:settings-device-rename:demo-linux");
  expect(app.value("id:settings-rename-input")).toBe("");
  expect(app.enabled("id:settings-rename-save")).toBe(false);
  await app.submit("id:settings-rename-input");
  expect(app.shows("id:settings-device:demo-linux >> text:另一台机器")).toBe(true);
  await app.type("id:settings-rename-input", "Studio");
  expect(app.enabled("id:settings-rename-save")).toBe(true);
  await app.press("id:settings-rename-save");
  await app.waitFor("id:settings-device:demo-linux >> text:Studio");
});

test("a named device renames from its own name, and saving it unchanged is not offered", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.press("id:settings-nav:account");
  await app.waitFor("id:settings-device:demo-linux");
  await app.press("id:settings-device-menu:demo-linux");
  await app.press("id:settings-device-rename:demo-linux");
  expect(app.value("id:settings-rename-input")).toBe("demo-linux");
  expect(app.enabled("id:settings-rename-save")).toBe(false);
});

test("account page carries the board's copy, groups and menu", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.press("id:settings-nav:account");
  await app.waitFor("id:settings-device:demo-linux");
  const page = app.texts().join("\n");
  for (const text of [
    "demo", "us***@example.test", "登录方式：邮箱、GitHub、通行密钥", "服务器", "relay.example.test",
    "中继只转发加密后的数据，看不到对话内容", "恢复码", "已于 11 月 25 日确认保存",
    "恢复码创建后无法再次查看。可以随时输入它，确认手里那份仍然有效。", "测试恢复码", "设备", "添加设备",
    "客户端", "机器", "已移除", "这台设备", "客户端 · 机器 · macOS 16.1 · 添加于 9 月 3 日",
    "2 小时前在线", "客户端 · iOS 20.1 · 添加于 10 月 20 日", "机器 · Linux x86_64 · 添加于 11 月 8 日",
    "客户端 · macOS 15.6 · 已于 11 月 2 日移除", "bosun join", "退出登录",
  ]) expect(page).toContain(text);
  // The header still names the methods, but no host supplies the account service's port: 管理登录方式 and 更改 (server) are not drawn.
  expect(page).not.toContain("管理登录方式");
  expect(page).not.toContain("更改");
  expect(app.shows("id:settings-device:air >> text:已移除")).toBe(true);
  expect(app.shows("id:settings-device-menu:air")).toBe(false);
  await app.press("id:settings-device-menu:demo-linux");
  expect(app.shows("id:settings-device-rename:demo-linux >> text:重命名")).toBe(true);
  expect(app.shows("id:settings-device-security:demo-linux >> text:查看安全码")).toBe(true);
  expect(app.shows("id:settings-device-remove:demo-linux")).toBe(false);
});

test("管理登录方式 is drawn only when the account service's port is supplied, 更改 only when its operation is", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.press("id:settings-nav:account");
  await app.waitFor("id:settings-relay");
  // The account names its methods in the header, yet without a port there is no button and no page behind one.
  expect(app.texts().join("\n")).toContain("登录方式：邮箱、GitHub、通行密钥");
  expect(app.shows("id:settings-manage-login")).toBe(false);
  expect(app.shows("id:settings-relay-change")).toBe(false);
  const withPort = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { login: "1" } } });
  await withPort.press("id:settings-nav:account");
  await withPort.waitFor("id:settings-relay");
  expect(withPort.shows("id:settings-manage-login >> text:管理登录方式")).toBe(true);
  const bare = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { bare: "1", login: "1" } } });
  await bare.press("id:settings-nav:account");
  await bare.waitFor("id:settings-device:demo-linux");
  // No profile header at all: the button (part of it) is not drawn either.
  expect(bare.shows("id:settings-manage-login")).toBe(false);
  const ops = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { ops: "1" } } });
  await ops.press("id:settings-nav:account");
  await ops.waitFor("id:settings-relay");
  expect(ops.shows("id:settings-relay-change >> text:更改")).toBe(true);
  expect(ops.shows("id:settings-manage-login")).toBe(false);
  expect(ops.texts().join("\n")).not.toMatch(unwired);
});

test("管理登录方式 opens the in-app page, never a web page, and the crumb and the sidebar leave it", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { login: "1" } } });
  await app.press("id:settings-nav:account");
  await app.press("id:settings-manage-login");
  await app.waitFor("id:login-methods-page");
  expect(app.shows("id:settings-account-page")).toBe(false);
  const page = app.texts().join("\n");
  // Breadcrumb 设置 / 账号与设备 / 登录方式; the sidebar keeps 账号与设备 selected.
  for (const text of ["设置", "账号与设备", "登录方式", "在新设备上登录 Bosun 时使用。登录后，新设备还需要在已有设备上批准才能读取对话。"]) {
    expect(page).toContain(text);
  }
  expect(page).not.toMatch(unwired);
  // The crumb goes back to the account page.
  await app.press("id:settings-crumb-account");
  await app.waitFor("id:settings-account-page");
  expect(app.shows("id:login-methods-page")).toBe(false);
  // Another page in the sidebar leaves it too.
  await app.press("id:settings-manage-login");
  await app.waitFor("id:login-methods-page");
  await app.press("id:settings-nav:privacy");
  expect(app.shows("id:login-methods-page")).toBe(false);
});

test("更改 asks for the new server, confirms the sign-out and passes the address to the operation", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { ops: "1" } } });
  await app.press("id:settings-nav:account");
  await app.press("id:settings-relay-change");
  await app.waitFor("id:settings-relay-dialog");
  const dialog = app.texts().join("\n");
  expect(dialog).toContain("更改服务器？");
  expect(dialog).toContain("这台设备上的登录信息和密钥会被清除");
  expect(app.shows("id:settings-relay-cancel >> text:取消")).toBe(true);
  expect(app.shows("id:settings-relay-confirm >> text:更改并退出登录")).toBe(true);
  // Cancel changes nothing.
  await app.press("id:settings-relay-cancel");
  expect(app.shows("id:settings-relay-dialog")).toBe(false);
  expect(app.shows("id:settings-relay-changed")).toBe(false);
  await app.press("id:settings-relay-change");
  await app.type("id:settings-relay-input", "relay.next.test");
  await app.press("id:settings-relay-confirm");
  await app.waitFor("text:服务器已更改为 relay.next.test");
  expect(app.shows("id:settings-relay-dialog")).toBe(false);
});

test("更改 reports a refused or failed change in its own words and keeps the dialog open", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { ops: "1" } } });
  await app.press("id:settings-nav:account");
  await app.press("id:settings-relay-change");
  await app.type("id:settings-relay-input", "bad");
  await app.press("id:settings-relay-confirm");
  await app.waitFor("text:/这个地址无法使用/");
  await app.press("id:settings-relay-cancel");
  await app.press("id:discard-discard");
  await app.press("id:settings-relay-change");
  await app.type("id:settings-relay-input", "boom");
  await app.press("id:settings-relay-confirm");
  await app.waitFor("text:更改未完成，请重试。");
  expect(app.texts().join("\n")).not.toContain("secret-token-123");
  expect(app.shows("id:settings-relay-dialog")).toBe(true);
  expect(app.shows("id:settings-relay-changed")).toBe(false);
});

test("account page draws only the facts it has", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", {
    platform: "macos", width: 1440, height: 1000, host: { params: { bare: "1" } },
  });
  await app.press("id:settings-nav:account");
  await app.waitFor("id:settings-device:demo-linux");
  expect(app.texts().join("\n")).not.toMatch(unwired);
  for (const id of ["settings-account-name", "settings-relay", "settings-recovery-status", "settings-recovery-test",
    "settings-add-device", "settings-signout", "settings-device-menu:demo-linux", "settings-device-menu:mini"]) {
    expect(app.shows(`id:${id}`)).toBe(false);
  }
});

test("privacy page lists the guarantees and observed facts as plain rows", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { page: "privacy" } } });
  await app.waitFor("id:settings-privacy-page");
  const page = app.texts().join("\n");
  for (const text of ["端到端加密", "已开启", "中继", "relay.example.test", "设备密钥", "仅本机", "使用数据和崩溃报告", "不发送", "本机缓存", "已加密"]) {
    expect(page).toContain(text);
  }
  expect(page).not.toMatch(unwired);
  await app.waitFor("id:settings-privacy-page >> text:/会话日志上传已关闭，遥测已关闭/");
});

test("account menu removes a device only when revocation is available", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", {
    platform: "macos", width: 1440, height: 1000, host: { params: { removal: "1" } },
  });
  await app.press("id:settings-nav:account");
  await app.waitFor("id:settings-device:demo-linux");
  await app.press("id:settings-device-menu:demo-linux");
  await app.press("id:settings-device-remove:demo-linux");
  await app.waitFor("id:settings-remove-dialog");
  const dialog = app.texts().join("\n");
  expect(dialog).toContain("移除 demo-linux？");
  for (const line of ["demo-linux 将立即断开，之后的新内容它无法解密", "它已经下载的旧内容不会被重新加密", "它写入的 6 个线程将变为只读", "相关会话密钥会自动轮换"]) {
    expect(dialog).toContain(line);
  }
  expect(dialog).not.toContain("•");
  expect(app.shows("id:settings-remove-confirm >> text:移除 demo-linux")).toBe(true);
  await app.press("id:settings-remove-cancel");
  expect(app.shows("id:settings-remove-dialog")).toBe(false);
  await app.press("id:settings-device-menu:demo-linux");
  await app.press("id:settings-device-remove:demo-linux");
  await app.press("id:settings-remove-confirm");
  await app.waitFor("id:settings-removed");
  // The device this client runs on cannot be removed from its own menu.
  await app.press("id:settings-device-menu:mini");
  expect(app.shows("id:settings-device-remove:mini")).toBe(false);
});

test("an account connection update keeps the same device menu open until tapped", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", {
    platform: "macos", width: 1440, height: 1000, clock: {},
    host: { params: { page: "account", removal: "1", reconnect: "1" } },
  });
  await app.waitFor("id:settings-relay-state >> text:重新连接中");
  await app.press("id:settings-device-menu:demo-linux");
  await app.waitFor("id:settings-device-remove:demo-linux");
  await app.clock!.runFor(1100);
  await app.waitFor("id:settings-relay-state >> text:在线");
  await app.press("id:settings-device-remove:demo-linux");
  await app.waitFor("id:settings-remove-dialog >> text:移除 demo-linux？");
  expect(app.shows("id:settings-removed")).toBe(false);
});

const removeFrom = async (app: Awaited<ReturnType<typeof open>>, id: string) => {
  await app.press("id:settings-nav:account");
  await app.waitFor(`id:settings-device:${id}`);
  await app.press(`id:settings-device-menu:${id}`);
  await app.press(`id:settings-device-remove:${id}`);
  await app.press("id:settings-remove-confirm");
};
const removalApp = (removal: string) => open("./testing/SettingsTestApp.tsx", {
  platform: "macos", width: 1440, height: 1000, host: { params: { removal } },
});

test("a removal says it is in progress, takes the row's menu away, and clears only when the roster lists the device removed", async () => {
  const app = await removalApp("pending");
  await removeFrom(app, "demo-linux");
  await app.waitFor("id:settings-device-removing:demo-linux");
  expect(app.texts()).toContain("正在移除…");
  expect(app.shows("id:settings-device-menu:demo-linux")).toBe(false);
  expect(app.shows("id:settings-removed")).toBe(false);
  await app.press("id:removal-release");
  await app.waitFor("id:settings-removed");
  expect(app.shows("id:settings-device-removing:demo-linux")).toBe(false);
  expect(app.shows("id:settings-device-removal:demo-linux")).toBe(false);
  expect(app.shows("id:settings-device-menu:demo-linux")).toBe(false);
  expect(app.shows("text:已移除")).toBe(true);
});

test("a refused removal says why, keeps the device, and 重试 asks for the confirmation again", async () => {
  const app = await removalApp("busy");
  await removeFrom(app, "demo-linux");
  await app.waitFor("id:settings-device-removal:demo-linux");
  expect(app.texts().join("\n")).toContain("移除未完成：另一个设备的移除还在进行");
  expect(app.shows("id:settings-device-removing:demo-linux")).toBe(false);
  expect(app.shows("id:settings-removed")).toBe(false);
  await app.press("id:settings-device-retry:demo-linux");
  await app.waitFor("id:settings-remove-dialog");
  await app.press("id:settings-remove-cancel");
  expect(app.shows("id:settings-device-removal:demo-linux")).toBe(true);
  // The row keeps its normal menu.
  expect(app.shows("id:settings-device-menu:demo-linux")).toBe(true);
});

test("a forked device list says what to do and offers no retry, since asking again returns the same answer", async () => {
  const app = await removalApp("fork");
  await removeFrom(app, "demo-linux");
  await app.waitFor("id:settings-device-removal:demo-linux");
  expect(app.texts().join("\n")).toContain("恢复码");
  expect(app.shows("id:settings-device-retry:demo-linux")).toBe(false);
});

test("a removal that is waiting on the roster clears when the roster lists the device removed by someone else", async () => {
  const app = await removalApp("pending");
  await removeFrom(app, "demo-linux");
  await app.waitFor("id:settings-device-removing:demo-linux");
  await app.waitFor("id:roster-remove");
  await app.press("id:roster-remove");
  await app.waitUntil(() => !app.shows("id:settings-device-removing:demo-linux"));
  expect(app.shows("id:settings-device-removal:demo-linux")).toBe(false);
  expect(app.shows("id:settings-device-menu:demo-linux")).toBe(false);
});

test("a removal with no reply is never shown as removed, and a client device's dialog has no line about threads", async () => {
  const app = await removalApp("lost");
  await app.press("id:settings-nav:account");
  await app.waitFor("id:settings-device:mbp");
  await app.press("id:settings-device-menu:mbp");
  await app.press("id:settings-device-remove:mbp");
  await app.waitFor("id:settings-remove-dialog");
  // A client device writes no threads: the board's other three lines only.
  expect(app.texts().join("\n")).not.toContain("写入");
  await app.press("id:settings-remove-confirm");
  await app.waitFor("id:settings-device-removal:mbp");
  expect(app.texts().join("\n")).toContain("移除未确认：没有收到确认");
  expect(app.shows("id:settings-removed")).toBe(false);
});

test("settings header keeps the brand on one line and a single content panel", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.waitFor("id:settings-navigation");
  expect(app.shows("id:settings-navigation >> text:Bosun")).toBe(true);
  expect(app.shows("id:settings-panel")).toBe(true);
  expect(app.shows("id:topbar >> id:chat-settings-close")).toBe(true);
  expect(app.shows("id:topbar >> id:toggle-details")).toBe(false);
});

test("all full-page destinations protect the draft and return with Escape", async () => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 1000, clock: {} });
  await app.waitFor("id:composer");
  await app.type("id:composer", "keep this draft");
  for (const section of ["notifications", "account", "machines", "import", "general", "appearance", "projects", "runtimes", "privacy", "about"]) {
    await app.press("id:settings");
    await app.press(`id:settings-nav:${section}`);
    expect(app.shows("id:sidebar")).toBe(false);
    expect(app.shows("id:composer")).toBe(false);
    await app.keyboard.press("mod+enter");
    await app.keyboard.press("mod+n");
    expect(app.shows("id:new-thread-view")).toBe(false);
    await app.keyboard.press("escape");
    await app.waitFor("id:composer");
    expect(app.value("id:composer")).toBe("keep this draft");
  }
});

test("responsive navigation reaches settings across the sidebar breakpoint", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 600 });
  for (const width of [360, 390, 767, 768, 769, 1024, 1280, 1440]) {
    await app.setViewport(width, width < 768 ? 500 : 600);
    if (width < 768) {
      await app.press("id:settings-section");
      await app.press("id:settings-section:machines");
      await app.press("id:settings-machine-select");
      await app.press("id:settings-machine-select:dev-vm");
    } else {
      await app.press("id:settings-machine:dev-vm");
    }
    await app.waitFor("id:settings-machine-page");
  }
});

// ---- dismissal (#302) ----

test("Escape closes an empty settings dialog, and Escape and 取消 ask first once something is typed", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params: { ops: "1" } } });
  await app.press("id:settings-nav:account");
  await app.press("id:settings-relay-change");
  await app.waitFor("id:settings-relay-dialog");
  // Nothing typed: Escape closes the dialog, not the settings page behind it.
  await app.keyboard.press("escape");
  await app.waitFor("id:settings-relay-dialog", { state: "gone" });
  expect(app.shows("id:settings-account-page")).toBe(true);

  await app.press("id:settings-relay-change");
  await app.type("id:settings-relay-input", "relay.next.test");
  await app.keyboard.press("escape");
  await app.waitFor("id:discard-confirm");
  expect(app.shows("id:settings-relay-dialog")).toBe(true);
  await app.press("id:discard-keep");
  await app.waitFor("id:settings-relay-input");
  expect(app.value("id:settings-relay-input")).toBe("relay.next.test");
  await app.press("id:settings-relay-cancel");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-discard");
  await app.waitFor("id:settings-relay-dialog", { state: "gone" });
  expect(app.shows("id:settings-relay-changed")).toBe(false);
});

test("renaming a device asks before a changed name is dropped and closes at once when nothing changed", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.press("id:settings-nav:account");
  await app.waitFor("id:settings-device:demo-linux");
  await app.press("id:settings-device-menu:demo-linux");
  await app.press("id:settings-device-rename:demo-linux");
  await app.waitFor("id:settings-rename-dialog");
  await app.press("id:settings-rename-cancel");
  await app.waitFor("id:settings-rename-dialog", { state: "gone" });

  await app.press("id:settings-device-menu:demo-linux");
  await app.press("id:settings-device-rename:demo-linux");
  await app.type("id:settings-rename-input", "-two");
  await app.press("id:settings-rename-cancel");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-keep");
  expect(app.shows("id:settings-rename-dialog")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-discard");
  await app.waitFor("id:settings-rename-dialog", { state: "gone" });
  expect(app.shows("id:settings-device:demo-linux >> text:demo-linux-two")).toBe(false);
});

test("the confirmation dialogs hold nothing, so Escape closes them without a question", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.press("id:settings-nav:account");
  await app.press("id:settings-signout");
  await app.waitFor("id:settings-signout-dialog");
  await app.keyboard.press("escape");
  await app.waitFor("id:settings-signout-dialog", { state: "gone" });
});
