import { expect, open, test, type App } from "nsh/test";

const UNWIRED = /未提供|尚未|未接入|未知|暂不|不可用/;

async function tryCapture(app: App, filename: string) {
  await new Promise((r) => setTimeout(r, 850));
  try {
    await app.screenshot(`screenshots/${filename}`);
  } catch {
    // Headless mode skips pixel capture.
  }
}

test("desktop Settings -> 存储 defaults OFF (internal server storage), toggles ON to configure external S3, validates test-before-save, and masks secrets permanently", async () => {
  const app = await open("./testing/StorageTestApp.tsx", {
    platform: "macos",
    width: 1440,
    height: 1000,
    host: { params: { mode: "empty" } },
  });
  await app.waitFor("id:settings-storage-page");
  expect(app.shows("id:settings-nav:storage")).toBe(true);
  expect(app.shows("id:storage-external-toggle")).toBe(true);
  expect(app.shows("text:服务端内部默认存储（默认）")).toBe(true);
  // External S3 form stays neatly collapsed by default when toggle is OFF!
  expect(app.shows("id:storage-form")).toBe(false);
  expect(app.texts().join("\n")).not.toMatch(UNWIRED);

  // Toggle ON reveals external S3 creation form; canceling cleanly returns to OFF
  await app.press("id:storage-external-toggle");
  await app.waitFor("id:storage-form");
  await app.press("id:storage-form-cancel");
  await app.waitUntil(() => !app.shows("id:storage-form"));
  expect(app.shows("text:服务端内部默认存储（默认）")).toBe(true);

  // Toggle ON again to configure external S3
  await app.press("id:storage-external-toggle");
  await app.waitFor("id:storage-form");

  // Save is disabled before testing
  expect(app.enabled("id:storage-save")).toBe(false);

  // Switch preset to Cloudflare R2
  await app.press("id:storage-provider");
  await app.press("id:storage-provider:r2");
  await app.type("id:storage-endpoint", "https://acct.r2.cloudflarestorage.com");
  await app.type("id:storage-bucket", "my-bosun-bucket");
  await app.type("id:storage-prefix", "bosun/");
  await app.type("id:storage-access-key", "AKIAIOSFODNN7EXAMPLE");
  await app.type("id:storage-secret-key", "BAD_SECRET");

  // Minimal IAM policy updates dynamically for bucket + prefix and grants only Put/Get/Delete
  const policyText = app.texts().join("\n");
  expect(policyText).toContain("arn:aws:s3:::my-bosun-bucket/bosun/*");
  expect(policyText).toContain("s3:PutObject");
  expect(policyText).toContain("s3:GetObject");
  expect(policyText).toContain("s3:DeleteObject");

  // Failing connection test shows specific error and keeps Save disabled
  await app.press("id:storage-test");
  await app.waitFor("id:storage-test-error");
  expect(app.texts().join("\n")).toContain("签名验证失败");
  expect(app.enabled("id:storage-save")).toBe(false);
  await tryCapture(app, "p26b-storage-test-fail-light.png");

  // Fix secret key -> test passes -> Save unlocks
  await app.type("id:storage-secret-key", "GOOD_SUPER_SECRET_NEVER_DISPLAYED");
  await app.press("id:storage-test");
  await app.waitFor("id:storage-test-ok");
  expect(app.enabled("id:storage-save")).toBe(true);
  await tryCapture(app, "p26b-storage-test-ok-light.png");

  // Save config -> switches to active external S3 status card; Secret Access Key NEVER shown again!
  await app.press("id:storage-save");
  await app.waitFor("id:storage-status-key");
  const afterSave = app.texts().join("\n");
  expect(afterSave).toContain("外部 S3");
  expect(afterSave).toContain("已保存 · AKIA••••MPLE");
  expect(afterSave).not.toContain("GOOD_SUPER_SECRET_NEVER_DISPLAYED");
  expect(app.shows("id:storage-rotate-keys")).toBe(true);
  await tryCapture(app, "p26b-storage-active-light.png");
});

test("desktop configured state toggles external S3 OFF/ON in 1 click without losing credentials, retries pending deletes, rotates keys, and warns on delete", async () => {
  const app = await open("./testing/StorageTestApp.tsx", {
    platform: "macos",
    width: 1440,
    height: 1000,
    colorScheme: "dark",
    host: { params: { mode: "rotation" } },
  });
  await app.waitFor("id:storage-rotation-banner");
  expect(app.texts().join("\n")).toContain("MacBook Air");
  expect(app.shows("id:storage-pending-deletes")).toBe(true);
  // Saved secret NEVER appears on screen
  expect(app.texts().join("\n")).not.toContain("wJalrXUtnFEMI");
  await tryCapture(app, "p26b-storage-rotation-dark.png");

  // Retry pending S3 deletes clears the count
  await app.press("id:storage-retry-deletes");
  await app.waitUntil(() => !app.shows("id:storage-pending-deletes"));

  // Toggle OFF -> switches back to internal server storage while preserving saved credentials!
  await app.press("id:storage-external-toggle");
  await app.waitFor("text:服务端内部默认存储（已保留外部 S3 配置）");
  expect(app.shows("id:storage-status-key")).toBe(true);

  // Toggle ON -> re-enables saved external S3 in 1 click without re-entering keys!
  await app.press("id:storage-external-toggle");
  await app.waitFor("text:外部 S3（Cloudflare R2 · bosun-team-blobs）");
  expect(app.shows("id:storage-form")).toBe(false);

  // Rotate keys via banner clears banner after passing test + save
  await app.press("id:storage-banner-rotate");
  await app.waitFor("id:storage-form");
  await app.type("id:storage-access-key", "AKIA_NEW_ROTATED_KEY");
  await app.type("id:storage-secret-key", "NEW_ROTATED_SECRET_NEVER_SHOWN");
  await app.press("id:storage-test");
  await app.waitFor("id:storage-test-ok");
  await app.press("id:storage-save");
  await app.waitUntil(() => !app.shows("id:storage-rotation-banner"));
  expect(app.texts().join("\n")).not.toContain("NEW_ROTATED_SECRET_NEVER_SHOWN");

  // Delete shows explicit warning about old attachments before confirming
  await app.press("id:storage-delete");
  await app.waitFor("id:storage-delete-dialog");
  expect(app.texts().join("\n")).toContain("之前存放在该存储桶的附件将无法下载");
  await app.press("id:storage-delete-confirm");
  await app.waitFor("text:服务端内部默认存储（默认）");
  expect(app.shows("id:storage-form")).toBe(false);
});

test("mobile Settings -> 存储 displays external S3 toggle, switches between internal & external S3, and runs 3-step connection test", async () => {
  const app = await open("./testing/StorageTestApp.tsx", {
    platform: "macos",
    width: 393,
    height: 852,
    host: { params: { mode: "mobile" } },
  });
  await app.waitFor("id:settings-page:storage");
  const initial = app.texts().join("\n");
  expect(initial).toContain("Cloudflare R2 · bosun-team-blobs");
  expect(initial).toContain("已保存 · AKIA••••MPLE");
  expect(initial).toContain("桌面端");
  expect(initial).not.toContain("wJalrXUtnFEMI");
  expect(app.shows("id:storage-secret-key")).toBe(false);
  expect(app.shows("id:mobile-storage-external-toggle")).toBe(true);

  // Mobile toggle switches OFF to internal server storage and back ON to external S3!
  await app.press("id:mobile-storage-external-toggle");
  await app.waitFor("text:服务端内部默认存储（已保留外部 S3）");
  await app.press("id:mobile-storage-external-toggle");
  await app.waitFor("text:Cloudflare R2 · bosun-team-blobs");

  await app.press("id:mobile-storage-test");
  await app.waitFor("id:mobile-storage-test-ok");
  expect(app.texts().join("\n")).toContain("写入加密测试对象");
  expect(app.texts().join("\n")).toContain("读取并校验解密");
  expect(app.texts().join("\n")).toContain("删除测试对象");
  await tryCapture(app, "p26b-storage-mobile-light.png");

  // Mobile with no saved config keeps toggle OFF & points user to desktop
  const emptyMobile = await open("./testing/StorageTestApp.tsx", {
    platform: "macos",
    width: 393,
    height: 852,
    host: { params: { mode: "mobile-empty" } },
  });
  await emptyMobile.waitFor("id:settings-page:storage");
  expect(emptyMobile.shows("text:服务端内部默认存储（默认）")).toBe(true);
  expect(emptyMobile.shows("id:mobile-storage-external-toggle")).toBe(true);
  expect(emptyMobile.texts().join("\n")).toContain("桌面端");
});

test("legacy unknown storageId renders non-fatal 需要更新 Bosun without crashing or reporting corrupted", async () => {
  const app = await open("./testing/StorageTestApp.tsx", {
    platform: "macos",
    width: 1000,
    height: 600,
    colorScheme: "dark",
    host: { params: { mode: "legacy-timeline" } },
  });
  await app.waitFor("id:legacy-timeline-root");
  const rendered = app.texts().join("\n");
  expect(rendered).toContain("diagram.png");
  expect(rendered).toContain("future-v2.pdf");
  expect(rendered).toContain("需要更新 Bosun");
  expect(rendered).not.toContain("附件已过期或无法验证");
  expect(rendered).not.toContain("损坏");
  await tryCapture(app, "p26b-legacy-storageid-dark.png");
});
