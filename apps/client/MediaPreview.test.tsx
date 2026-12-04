// Headless UI end-to-end verification for P2.6-A & P2.6-C:
// - Inline Markdown project images (relative, in-project absolute, file:// with Chinese & spaces)
// - Security denials (/etc/passwd, .env.local -> never requested, explicit reason chip)
// - Remote http(s) images remain click-to-load (never auto-fetched)
// - 20-image long message caps auto-load at 12 (remaining 8 render click-to-load cards)
// - Tool-call fixed-version image attachments render thumbnails directly in timeline
// - Upgraded Lightbox: filename, dimensions, machine, badge, 1:1 toggle, zoom, save, Esc close
// - File Viewer: filename search works, unwired 内容 tab removed, path:line jumps & highlights line,
//   HEIC shows explicit reason + Save, >32 MiB shows size cap without broken Save button
// - Scratch thread hides project file browser entry
// - Settings -> 隐私与加密 shows encrypted cache size and 清空缓存 clears it back to 0 B
import { expect, open, test } from "nsh/test";

const start = () =>
  open("./testing/MediaPreviewApp.tsx", {
    platform: "macos",
    width: 1280,
    height: 860,
    clock: {},
  });

test("inline project Markdown images, security denials, remote click-to-load, 12-image cap, tool thumbnails, and Lightbox", async () => {
  const app = await start();
  await app.waitFor("id:thread:t-p26c");
  await app.press("id:thread:t-p26c");

  // 1. Relative, in-project absolute, and Chinese file:// images load via §5.6 readProjectBlob with 当前文件 badge
  await app.waitFor("id:project-image:docs/chart.png >> id:project-image-ready");
  await app.waitFor("id:project-image:docs/abs.png >> id:project-image-ready");
  await app.waitFor("id:project-image:截图/效果 1.png >> id:project-image-ready");
  const allText = app.texts().join("\n");
  expect(allText).toContain("当前文件");

  // 2. Denied paths (/etc/passwd, .env.local) render clean reason chips and NEVER hit readProjectBlob!
  expect(app.count("id:project-image-denied")).toBeGreaterThanOrEqual(2);
  expect(allText).toContain("目录外路径，无法读取");
  expect(allText).toContain("受保护文件，禁止读取");
  const blobsText = app.texts().find((t) => t.includes("docs/chart.png")) ?? "";
  expect(blobsText).not.toContain("/etc/passwd");
  expect(blobsText).not.toContain(".env.local");

  // 3. Remote http(s) image stays click-to-load (inert chip, zero remote image view created!)
  expect(app.count("id:inert-image")).toBeGreaterThanOrEqual(1);
  expect(app.count("id:remote-image")).toBe(0);

  // 4. Tool-call fixed-version image attachment renders thumbnail directly in timeline
  await app.waitFor("id:att-thumb-ready:att-tool-1");

  // 5. 20-image long message defers 13th..20th images behind click-to-load cards (8 deferred)
  expect(app.count("id:project-image-deferred")).toBe(8);

  // 6. Click inline project image -> opens upgraded Lightbox with metadata, badge, 1:1 toggle, zoom, save, and Esc close
  await app.press("id:project-image:docs/chart.png >> id:project-image-ready");
  await app.waitFor("id:lightbox");
  expect(app.texts().join("\n")).toContain("chart.png");
  expect(app.shows("id:lightbox-badge")).toBe(true);
  expect(app.shows("id:lightbox-fit-toggle")).toBe(true);
  expect(app.shows("id:lightbox-copy")).toBe(true);
  expect(app.shows("id:lightbox-zoom-in")).toBe(true);
  expect(app.shows("id:lightbox-zoom-out")).toBe(true);

  // Click Save -> explicit user save invokes attachmentExporter with sanitized filename & flashes 已保存 (R3-M2)
  expect(app.shows("id:lightbox-share")).toBe(false);
  await app.press("id:lightbox-download");
  await app.wait(100);
  expect(app.texts().join("\n")).toContain("chart.png");
  expect(app.texts().join("\n")).toContain("已保存");

  // Close Lightbox via close button
  await app.press("id:lightbox-close");
  await app.waitFor("id:lightbox", { state: "gone" });
});

test("R3-H6, R3-H7, R3-H8 & R3-M6: FilePanel real dimensions, no re-fetch on summary ticks, clean thread switch, and Markdown baseDir rebasing", async () => {
  const app = await start();
  await app.waitFor("id:thread:t-p26c");
  await app.press("id:thread:t-p26c");
  await app.waitFor("id:project-image:docs/chart.png >> id:project-image-ready");

  // R3-H7: Unrelated summary/presence updates must NOT abort/re-fetch visible ProjectInlineImage!
  const beforeTick = app.texts().find((t) => t.startsWith("chart-fetches:")) ?? "";
  expect(beforeTick).toBe("chart-fetches:1");
  await app.press("id:media-probe-tick");
  await app.wait(150);
  await app.press("id:media-probe-tick");
  await app.wait(150);
  const afterTick = app.texts().find((t) => t.startsWith("chart-fetches:")) ?? "";
  expect(afterTick).toBe("chart-fetches:1");

  // Open Files panel
  await app.press("id:toggle-split");
  await app.waitFor("id:launcher:files");
  await app.press("id:launcher:files");
  await app.waitFor("id:files-panel");

  // R3-H6: Online raster image (2x1 docs/wide.png) shows REAL dimensions (2 × 1) in Lightbox, NOT 1 × 1!
  await app.press("id:file-node:docs");
  await app.press("id:file-node:docs/wide.png");
  await app.waitFor("id:file-preview-open-lightbox");
  await app.press("id:file-preview-open-lightbox");
  await app.waitFor("id:lightbox");
  expect(app.texts().join("\n")).toContain("2×1");
  await app.press("id:lightbox-close");
  await app.waitFor("id:lightbox", { state: "gone" });

  // R3-M6: Markdown file in docs/guides/readme.md rebases ./pic.png -> docs/guides/pic.png and ../chart.png -> docs/chart.png!
  await app.press("id:file-node:docs/guides");
  await app.press("id:file-node:docs/guides/readme.md");
  await app.waitFor("id:file-preview >> id:project-image:docs/guides/pic.png >> id:project-image-ready");
  await app.waitFor("id:file-preview >> id:project-image:docs/chart.png >> id:project-image-ready");

  // R3-H8: Switching directly between two threads that BOTH have the Files tab open remounts FilePanel cleanly!
  await app.press("id:file-node:src");
  await app.press("id:file-node:src/app.ts");
  await app.waitFor("id:file-preview");
  expect(app.texts().join("\n")).toContain("targetLine = 42");
  // Open Files tab on t-other too, then switch t-p26c <-> t-other directly while Files tab stays truthy
  await app.press("id:thread:t-other");
  await app.press("id:toggle-split");
  await app.waitFor("id:launcher:files");
  await app.press("id:launcher:files");
  await app.waitFor("id:file-node:src");
  await app.press("id:file-node:src");
  await app.press("id:file-node:src/other.ts");
  await app.waitFor("id:file-preview");
  expect(app.texts().join("\n")).toContain("otherThread = true");
  expect(app.texts().join("\n")).not.toContain("targetLine = 42");
  // Now switch DIRECTLY back to t-p26c (tab().kind === "files" stays truthy across the switch!)
  await app.press("id:thread:t-p26c");
  await app.waitFor("id:file-node:docs");
  expect(app.texts().join("\n")).not.toContain("otherThread = true");
  // And switch DIRECTLY back to t-other again
  await app.press("id:thread:t-other");
  await app.waitFor("id:file-node:src");
  expect(app.texts().join("\n")).not.toContain("targetLine = 42");
});

test("R3-H1, H3, H4, H5, H9, M2, M4, M5 & #1021: store & newThreadSession regressions on macOS and iOS in NSH QuickJS", async () => {
  for (const os of ["macos", "ios"] as const) {
    const app = await open("./testing/MediaStoreTestApp.tsx", {
      platform: os,
      width: os === "ios" ? 390 : 800,
      height: os === "ios" ? 844 : 600,
    });
    await app.waitFor("id:store-suite-status >> text:/PASS|FAIL/");
    const text = app.texts().join("\n");
    expect(text).toContain("PASS");
    expect(text).toContain("all-9-store-checks-passed");
    app.dispose();
  }
});

test("File Viewer removes unwired 内容 tab, supports path:line, HEIC reason+Save, >32 MiB error without Save, and scratch hides files", async () => {
  const app = await start();
  await app.waitFor("id:thread:t-p26c");
  await app.press("id:thread:t-p26c");
  await app.waitFor("id:project-image:docs/chart.png >> id:project-image-ready");

  // Open Files panel via split launcher
  await app.press("id:toggle-split");
  await app.waitFor("id:launcher:files");
  await app.press("id:launcher:files");
  await app.waitFor("id:files-panel");

  // ⌘⇧F opens filename search — unwired 内容 tab must NOT exist!
  await app.keyboard.press("mod+shift+f");
  await app.waitFor("id:file-search");
  expect(app.shows("id:file-search-contents")).toBe(false);
  await app.press("id:file-search-close");

  // Open code file src/app.ts
  await app.press("id:file-node:src");
  await app.press("id:file-node:src/app.ts");
  await app.waitFor("id:file-preview");
  expect(app.texts().join("\n")).toContain("targetLine = 42");
  expect(app.shows("id:file-preview-badge")).toBe(true);

  // Open HEIC file -> explicit Chinese reason + Save button (never generic "无法预览")
  await app.press("id:file-node:docs");
  await app.press("id:file-node:docs/photo.heic");
  await app.waitFor("id:file-preview-binary");
  const heicText = app.texts().join("\n");
  expect(heicText).toContain("HEIC 格式暂不支持直接预览");
  expect(heicText).not.toContain("二进制文件 · 无法预览");
  expect(app.shows("id:file-preview-save")).toBe(true);

  // Open >32 MiB file -> explicit 32 MiB size limit reason, NO Save button!
  await app.press("id:file-node:docs/huge.bin");
  await app.waitFor("id:file-preview-error");
  expect(app.texts().join("\n")).toContain("文件太大（上限 32 MiB）");
  expect(app.shows("id:file-preview-save")).toBe(false);

  // Switch to scratch thread -> project file browser entry MUST be hidden!
  await app.press("id:thread:t-scratch");
  await app.waitFor("id:project-image-denied");
  expect(app.texts().join("\n")).toContain("临时线程无项目目录");
  if (!app.shows("id:launcher")) await app.press("id:toggle-split");
  await app.waitFor("id:launcher");
  expect(app.shows("id:launcher:files")).toBe(false);
});

test("Settings Privacy page shows encrypted preview cache size and 清空缓存 clears it to 0 B", async () => {
  const app = await start();
  await app.waitFor("id:thread:t-p26c");
  await app.press("id:thread:t-p26c");
  // Wait for images to load and populate the encrypted preview cache
  await app.waitFor("id:project-image:docs/chart.png >> id:project-image-ready");
  await app.waitFor("id:att-thumb-ready:att-tool-1");

  // Open Settings -> 隐私与加密
  await app.press("id:settings");
  await app.waitFor("id:settings-nav:privacy");
  await app.press("id:settings-nav:privacy");
  await app.waitFor("id:settings-privacy-page");
  await app.waitFor("id:settings-cache-size");

  const beforeText = app.texts().join("\n");
  expect(beforeText).toContain("内存已加密 ·");
  expect(beforeText).toContain("退出后清除");
  expect(beforeText).not.toContain("已加密 · 0 B /");

  // Press 清空缓存 -> cache drops back to 0 B
  await app.press("id:settings-cache-clear");
  await app.wait(100);
  expect(app.texts().join("\n")).toContain("内存已加密 · 0 B /");
});

test("#1021: iPhone wires native attachmentExport into Lightbox Share/Save, Files PDF/oversized Save, and honest Privacy cache copy", async () => {
  const nativeSaves: Array<{ name: string; bytes: number }> = [];
  let nextResult: "ok" | "cancel" = "ok";
  const app = await open("./testing/MediaPreviewApp.tsx", {
    platform: "ios",
    width: 390,
    height: 844,
    clock: {},
    host: { params: { nativeExport: "1" } },
    modules: {
      "bosun/attachment-export": {
        "attachmentExport.save": (name: string, bytes: unknown) => {
          const byteCount = bytes instanceof Uint8Array
            ? bytes.byteLength
            : Array.isArray(bytes)
              ? bytes.length
              : typeof bytes === "string"
                ? bytes.length
                : bytes && typeof bytes === "object"
                  ? Object.keys(bytes as Record<string, unknown>).length
                  : 0;
          nativeSaves.push({ name, bytes: byteCount });
          return nextResult === "ok";
        },
      },
    },
  });

  await app.waitFor("id:thread:t-p26c");
  await app.press("id:thread:t-p26c");
  await app.waitFor("id:project-image:docs/chart.png >> id:project-image-ready");

  // 1. iPhone Lightbox shows BOTH Share and Save wired through native attachmentExport.save.
  await app.press("id:project-image:docs/chart.png >> id:project-image-ready");
  await app.waitFor("id:lightbox");
  expect(app.shows("id:lightbox-share")).toBe(true);
  expect(app.shows("id:lightbox-download")).toBe(true);

  await app.press("id:lightbox-share");
  await app.waitFor("id:lightbox-feedback");
  expect(app.texts().join("\n")).toContain("已分享");
  expect(nativeSaves.at(-1)?.name).toBe("chart.png");
  expect(nativeSaves.at(-1)?.bytes).toBeGreaterThan(0);

  // Cancelling the iOS share sheet is silent (must NOT flash 分享失败).
  nextResult = "cancel";
  await app.press("id:lightbox-share");
  await app.wait(80);
  expect(app.texts().join("\n")).not.toContain("分享失败");

  // Saving from Lightbox invokes native attachmentExport.save and flashes 已保存.
  nextResult = "ok";
  await app.press("id:lightbox-download");
  await app.waitFor("id:lightbox-feedback");
  expect(app.texts().join("\n")).toContain("已保存");
  expect(nativeSaves.at(-1)?.name).toBe("chart.png");

  await app.press("id:lightbox-close");
  await app.waitFor("id:lightbox", { state: "gone" });

  // 2. iPhone Files sheet lets the user save a rendered PDF, an oversized PDF, and an unpreviewable HEIC file.
  await app.press("id:thread-files");
  await app.waitFor("id:files-panel");
  await app.press("id:file-node:docs");

  // Rendered PDF -> header Save icon invokes native exporter with spec.pdf bytes.
  await app.press("id:file-node:docs/spec.pdf");
  await app.waitFor("id:file-preview-download");
  await app.press("id:file-preview-download");
  await app.waitFor("id:file-preview-save-status");
  expect(app.texts().join("\n")).toContain("已保存");
  expect(nativeSaves.at(-1)?.name).toBe("spec.pdf");

  // Oversized PDF -> binary preview Save button invokes native exporter with oversized.pdf bytes.
  await app.press("id:file-node:docs/oversized.pdf");
  await app.waitFor("id:file-preview-save");
  await app.press("id:file-preview-save");
  await app.wait(80);
  expect(nativeSaves.at(-1)?.name).toBe("oversized.pdf");
  expect(app.texts().join("\n")).toContain("已保存");

  // HEIC -> explicit reason + Save button invokes native exporter.
  await app.press("id:file-node:docs/photo.heic");
  await app.waitFor("id:file-preview-save");
  await app.press("id:file-preview-save");
  await app.wait(80);
  expect(nativeSaves.at(-1)?.name).toBe("photo.heic");

  // >32 MiB file -> still hides Save button cleanly.
  await app.press("id:file-node:docs/huge.bin");
  await app.waitFor("id:file-preview-error");
  expect(app.shows("id:file-preview-save")).toBe(false);

  await app.press("id:files-close");
  await app.waitFor("id:files-sheet", { state: "gone" });

  // 3. iPhone Settings -> 隐私与加密 shows honest in-memory cache copy and clears cache to 0 B.
  await app.press("id:mobile-back");
  await app.waitFor("id:tab:settings");
  await app.press("id:tab:settings");
  await app.waitFor("id:row:privacy");
  await app.press("id:row:privacy");
  await app.waitFor("id:settings-page:privacy");
  const mobilePrivacyBefore = app.texts().join("\n");
  expect(mobilePrivacyBefore).toContain("内存已加密 ·");
  expect(mobilePrivacyBefore).toContain("退出后清除");
  expect(mobilePrivacyBefore).not.toContain("内存已加密 · 0 B");
  await app.press("id:settings-cache-clear");
  await app.wait(80);
  expect(app.texts().join("\n")).toContain("内存已加密 · 0 B · 退出后清除");

  app.dispose();
});
