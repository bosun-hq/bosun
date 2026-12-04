// Headless NSH UI tests for 发布网站 on the desktop Artifact panel and 设置 › 发布网站 (testing/ArtifactPublishApp.tsx).
// The publish port is a fake that counts its calls on screen; nothing here reaches here.now.
import { expect, open, test } from "nsh/test";

const desktop = { platform: "macos" as const, width: 1280, height: 860 };

async function openDashboard(params: Record<string, string> = {}) {
  const app = await open("./testing/ArtifactPublishApp.tsx", { ...desktop, host: { params } });
  await app.waitFor("id:artifact-card:art_dashboard");
  await app.press("id:artifact-card:art_dashboard");
  await app.waitFor("id:artifact-panel:art_dashboard");
  return app;
}

test("without a publish port there is no 发布网站 button", async () => {
  const app = await openDashboard({ publisher: "none" });
  await app.waitFor("id:artifact-webview");
  expect(app.count("id:artifact-publish")).toBe(0);
});

test("a Markdown Artifact has no 发布网站 button", async () => {
  const app = await open("./testing/ArtifactPublishApp.tsx", desktop);
  await app.waitFor("id:artifact-card:art_notes");
  await app.press("id:artifact-card:art_notes");
  await app.waitFor("id:artifact-panel:art_notes");
  expect(app.count("id:artifact-publish")).toBe(0);
});

test("without a configured key the dialog points at the settings and nothing is previewed", async () => {
  const app = await openDashboard({ publisher: "unset" });
  await app.press("id:artifact-publish");
  await app.waitFor("id:publish-setup");
  await app.waitFor("text:/targets=1 previews=0 publishes=0/");
  // The internal Artifact stays open behind the dialog.
  expect(app.shows("id:artifact-webview")).toBe(true);
  await app.press("id:publish-open-settings");
  await app.waitFor("id:artifact-publish-dialog", { state: "gone" });
  await app.waitFor("text:settings=publish");
});

test("the confirmation lists destination, access and every file; nothing is published before 发布", async () => {
  const app = await openDashboard();
  await app.press("id:artifact-publish");
  await app.waitFor("id:publish-confirm");
  await app.waitFor("text:here.now · 个人站点");
  await app.waitFor("text:知道链接的人都能访问，无需登录");
  await app.waitFor("id:publish-side-effect");
  await app.waitFor("text:25 个文件 · 共 25.7 KB");
  await app.waitFor("id:publish-file:index.html");
  expect(app.count("id:publish-files")).toBe(1);
  await app.waitFor("text:/targets=1 previews=1 publishes=0/");

  // 取消 publishes nothing.
  await app.press("id:publish-cancel");
  await app.waitFor("id:artifact-publish-dialog", { state: "gone" });
  await app.waitFor("text:/targets=1 previews=1 publishes=0/");
});

test("publishing shows its phases, survives closing the dialog, and ends with a link to copy or open", async () => {
  const app = await openDashboard();
  await app.press("id:artifact-publish");
  await app.waitFor("id:publish-confirm");
  await app.press("id:publish-confirm");
  await app.waitFor("text:/publishes=1 saves=0 deletes=0 digest=digest-art_dashboard-1/");
  await app.waitFor("text:正在创建站点…");
  await app.press("id:probe-progress");
  await app.waitFor("text:正在上传 3/25");

  // Hide the dialog mid-publish, then close the whole panel: reopening shows where it is.
  await app.press("id:publish-hide");
  await app.waitFor("id:artifact-publish-dialog", { state: "gone" });
  await app.press("id:probe-close-panel");
  await app.waitFor("id:artifact-panel:art_dashboard", { state: "gone" });
  await app.press("id:artifact-card:art_dashboard");
  await app.waitFor("id:artifact-publish");
  await app.press("id:artifact-publish");
  await app.waitFor("text:正在上传 3/25");
  await app.waitFor("text:/previews=1 publishes=1/");

  await app.press("id:probe-finish");
  await app.waitFor("id:publish-url");
  await app.waitFor("text:https://synthetic-site.here.now/");
  await app.waitFor("id:publish-copy");
  await app.waitFor("id:publish-open");
  await app.press("id:publish-done");
  await app.waitFor("id:artifact-publish-dialog", { state: "gone" });
});

test("an interrupted upload retries with the same digest", async () => {
  const app = await openDashboard({ fail: "interrupted" });
  await app.press("id:artifact-publish");
  await app.press("id:publish-confirm");
  await app.waitFor("id:publish-error:interrupted");
  await app.waitFor("text:上传中断。请检查网络，再重试续传。");
  await app.press("id:publish-retry");
  await app.waitFor("text:/previews=1 publishes=2 saves=0 deletes=0 digest=digest-art_dashboard-1/");
});

test("a changed manifest goes back to a fresh preview and a new confirmation", async () => {
  const app = await openDashboard();
  await app.press("id:artifact-publish");
  await app.waitFor("id:publish-confirm");
  await app.press("id:probe-change-manifest");
  await app.press("id:publish-confirm");
  await app.waitFor("id:publish-error:manifest_changed");
  expect(app.count("id:publish-retry")).toBe(0);
  await app.press("id:publish-repreview");
  await app.waitFor("text:/previews=2 publishes=1/");
  await app.waitFor("id:publish-confirm");
  await app.press("id:publish-confirm");
  await app.waitFor("text:/publishes=2 saves=0 deletes=0 digest=digest-art_dashboard-2/");
});

test("an unknown create result says to check here.now and offers no retry", async () => {
  const app = await openDashboard({ fail: "create_unknown" });
  await app.press("id:artifact-publish");
  await app.press("id:publish-confirm");
  await app.waitFor("id:publish-error:create_unknown");
  await app.waitFor("text:创建结果未知。请先到 here.now 控制台检查是否已创建站点。");
  expect(app.count("id:publish-retry")).toBe(0);
  expect(app.count("id:publish-repreview")).toBe(0);
  await app.waitFor("text:如果站点其实已创建，再次发布会创建第二个站点。");
  await app.press("id:publish-clear-unknown");
  await app.waitFor("id:publish-confirm");
  await app.waitFor("text:/previews=2 publishes=1.*cleared=true/");
  await app.press("id:publish-confirm");
  await app.waitFor("text:/previews=2 publishes=2/");
});

test("a rejected key points at the settings; busy offers no retry", async () => {
  const rejected = await openDashboard({ fail: "credentials_rejected" });
  await rejected.press("id:artifact-publish");
  await rejected.press("id:publish-confirm");
  await rejected.waitFor("id:publish-error:credentials_rejected");
  await rejected.waitFor("id:publish-open-settings");

  const busy = await openDashboard({ fail: "busy" });
  await busy.press("id:artifact-publish");
  await busy.press("id:publish-confirm");
  await busy.waitFor("id:publish-error:busy");
  await busy.waitFor("text:发布操作正在进行，请等待完成。");
  expect(busy.count("id:publish-retry")).toBe(0);
  await busy.waitFor("text:/publishes=1 saves=0/");
});

test("settings: the key is masked, saved by format only, then shown only as configured; delete explains its scope", async () => {
  const app = await open("./testing/ArtifactPublishApp.tsx", { ...desktop, host: { params: { mode: "settings", publisher: "unset" } } });
  await app.waitFor("id:settings-publish-page");
  await app.waitFor("text:未配置");
  await app.press("id:publish-key-edit");
  await app.waitFor("id:publish-key-input");
  await app.waitFor("text:保存时只检查格式（16–256 位字母、数字、- 或 _）。密钥在发布时才由 here.now 服务端验证。");
  await app.type("id:publish-key-input", "short");
  await app.waitFor("id:publish-key-format");
  expect(app.enabled("id:publish-key-save")).toBe(false);
  await app.waitFor("text:/saves=0/");
  await app.clear("id:publish-key-input");
  await app.type("id:publish-key-input", "synthetic-key-0123456789");
  await app.press("id:publish-key-save");
  await app.waitFor("text:/saves=1/");
  await app.waitFor("text:已配置");
  await app.waitFor("id:publish-key-form", { state: "gone" });

  await app.press("id:publish-key-delete");
  await app.waitFor("id:publish-key-delete-dialog");
  await app.waitFor("text:只删除这台 Mac 上的密钥配置");
  await app.waitFor("text:已发布的页面仍在 here.now 上，撤下或删除需要在 here.now 上操作");
  await app.press("id:publish-key-delete-confirm");
  await app.waitFor("id:publish-key-delete-dialog", { state: "gone" });
  await app.waitFor("text:未配置");
  await app.waitFor("text:/deletes=1/");
});
