import { describe, expect, spyOn, test } from "bun:test";
import { ProtocolError, type CommandEnvelope } from "@bosun/protocol";
import { FileCommandClient } from "../../apps/client/src/commands/file-client";
import { localUrl, sha256Hex } from "../../apps/client/src/data/attachments";
import {
  detectMagicFile,
  extensionOf,
  MAX_AUTO_LOAD_IMAGES_PER_MESSAGE,
  resolveProjectImagePath,
  validateRasterBytes,
} from "../../apps/client/src/data/media-safety";
import {
  DEFAULT_PREVIEW_CACHE_MAX_BYTES,
  EncryptedPreviewCache,
  registerPreviewCache,
  wipeAllPreviewCaches,
} from "../../apps/client/src/data/preview-cache";
import {
  classifyResourceError,
  DEFAULT_LIVE_HANDLE_MAX_BYTES,
  MachineReadScheduler,
  MAX_CONCURRENT_READS_PER_MACHINE,
  ResourcePreviewManager,
} from "../../apps/client/src/data/resource-preview";
import type { DataSource } from "../../apps/client/src/data/source";
import type { DataEvent } from "../../apps/client/src/data/types";

// Valid 1x1 PNG
const PNG_A = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

// Distinct valid 2x1 PNG
const PNG_B = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
);

// Valid 1x1 GIF89a
const GIF_1X1 = Uint8Array.from(
  Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
);

// Craft a GIF with 650 image descriptors (>600 cap)
function makeHugeAnimatedGif(frames: number): Uint8Array {
  const header = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00];
  const frameBlock = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 0]; // 12 bytes per frame
  const out = new Uint8Array(header.length + frames * frameBlock.length + 1);
  out.set(header, 0);
  let pos = header.length;
  for (let i = 0; i < frames; i++) {
    out.set(frameBlock, pos);
    pos += frameBlock.length;
  }
  out[pos] = 0x3b;
  return out;
}

describe("P2.6-C Markdown image path resolution & security boundaries", () => {
  const root = "/Users/alice/work/bosun";

  test("normalizes relative, in-project absolute, file://, spaces, and Chinese paths without leaking host paths", () => {
    expect(resolveProjectImagePath("./docs/arch.png", root)).toEqual({
      kind: "project",
      relativePath: "docs/arch.png",
      name: "arch.png",
    });
    expect(resolveProjectImagePath("/Users/alice/work/bosun/assets/diagram.webp", root)).toEqual({
      kind: "project",
      relativePath: "assets/diagram.webp",
      name: "diagram.webp",
    });
    expect(resolveProjectImagePath("file:///Users/alice/work/bosun/%E6%88%AA%E5%9B%BE/%E6%95%88%E6%9E%9C%201.png", root)).toEqual({
      kind: "project",
      relativePath: "截图/效果 1.png",
      name: "效果 1.png",
    });
    expect(resolveProjectImagePath("截图/测试 图.jpg", root)).toEqual({
      kind: "project",
      relativePath: "截图/测试 图.jpg",
      name: "测试 图.jpg",
    });
  });

  test("remote http(s) stays click-to-load remote; denied paths are blocked with explicit reasons", () => {
    expect(resolveProjectImagePath("https://example.com/a.png", root)).toEqual({ kind: "remote" });
    expect(resolveProjectImagePath("http://example.com/a.png", root)).toEqual({ kind: "remote" });

    // Outside project
    expect(resolveProjectImagePath("/etc/passwd", root)).toMatchObject({ kind: "denied", reason: "outside_project" });
    expect(resolveProjectImagePath("../../secret.png", root)).toMatchObject({ kind: "denied", reason: "outside_project" });
    expect(resolveProjectImagePath("file:///etc/hosts", root)).toMatchObject({ kind: "denied", reason: "outside_project" });
    expect(resolveProjectImagePath("~/Desktop/pic.png", root)).toMatchObject({ kind: "denied", reason: "outside_project" });

    // §5.6 denylist: .env*, .git, private keys, .netrc
    expect(resolveProjectImagePath(".env", root)).toMatchObject({ kind: "denied", reason: "protected" });
    expect(resolveProjectImagePath("sub/.env.production", root)).toMatchObject({ kind: "denied", reason: "protected" });
    expect(resolveProjectImagePath(".git/config", root)).toMatchObject({ kind: "denied", reason: "protected" });
    expect(resolveProjectImagePath("keys/server.pem", root)).toMatchObject({ kind: "denied", reason: "protected" });
    expect(resolveProjectImagePath("id_ed25519", root)).toMatchObject({ kind: "denied", reason: "protected" });

    // Scratch thread has no project directory
    expect(resolveProjectImagePath("docs/a.png", "", { scratch: true })).toMatchObject({ kind: "denied", reason: "scratch" });

    // Unsafe schemes
    expect(resolveProjectImagePath("javascript:alert(1)", root)).toMatchObject({ kind: "denied", reason: "unsupported_scheme" });
  });
});

describe("P2.6-C magic-byte verification & decode safety caps", () => {
  test("verifies magic headers and rejects mismatched extensions, 100MP bombs, huge GIFs, HEIC/SVG/HTML", () => {
    expect(validateRasterBytes(PNG_A, "shot.png")).toEqual({ ok: true, mime: "image/png", width: 1, height: 1 });
    expect(validateRasterBytes(GIF_1X1, "anim.gif")).toEqual({ ok: true, mime: "image/gif", width: 1, height: 1, frames: 1 });

    // Extension vs content mismatch (.png containing HTML or JPEG)
    const fakePngHtml = validateRasterBytes(new TextEncoder().encode("<!doctype html><html><script>alert(1)</script></html>"), "evil.png");
    expect(fakePngHtml.ok).toBe(false);
    if (!fakePngHtml.ok) expect(fakePngHtml.code).toBe("mismatch");

    const fakeJpgWithPng = validateRasterBytes(PNG_A, "photo.jpg");
    expect(fakeJpgWithPng.ok).toBe(false);
    if (!fakeJpgWithPng.ok) expect(fakeJpgWithPng.code).toBe("mismatch");

    // 100MP PNG bomb (10001 x 10001 = 100,020,001 pixels)
    const bomb = new Uint8Array(PNG_A);
    new DataView(bomb.buffer).setUint32(16, 10_001, false);
    new DataView(bomb.buffer).setUint32(20, 10_001, false);
    const bombRes = validateRasterBytes(bomb, "bomb.png");
    expect(bombRes.ok).toBe(false);
    if (!bombRes.ok) {
      expect(bombRes.code).toBe("too_many_pixels");
      expect(bombRes.message).toContain("1 亿像素");
    }

    // Huge animated GIF (>600 frames)
    const hugeGif = validateRasterBytes(makeHugeAnimatedGif(650), "huge.gif");
    expect(hugeGif.ok).toBe(false);
    if (!hugeGif.ok) expect(hugeGif.code).toBe("too_many_frames");

    // HEIC, SVG, HTML never raster-decoded or executed
    const heicBytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0]);
    expect(detectMagicFile(heicBytes).kind).toBe("heic");
    expect(validateRasterBytes(heicBytes, "IMG_001.heic")).toMatchObject({ ok: false, code: "unsupported_format" });

    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(detectMagicFile(svgBytes).kind).toBe("svg");
    expect(validateRasterBytes(svgBytes, "icon.svg")).toMatchObject({ ok: false, code: "unsupported_format" });

    const htmlBytes = new TextEncoder().encode("<html><body>hi</body></html>");
    expect(detectMagicFile(htmlBytes).kind).toBe("html");
  });
});

describe("P2.6-C 500MB encrypted preview cache (LRU + wipe on sign-out / device removal)", () => {
  test("stores only ciphertext at rest, evicts LRU over cap, tracks live file changes, and wipes on sign-out", async () => {
    const cache = new EncryptedPreviewCache(1600);
    const unregister = registerPreviewCache(cache);
    const secret = new TextEncoder().encode("SENSITIVE-SECRET-PLAINTEXT-BODY-1234567890".repeat(8)); // ~336 bytes
    const d1 = await sha256Hex(secret);
    cache.put("thr_1", d1, secret, { name: "a.png", mime: "image/png", bytes: secret.length }, { accountId: "acc_1", projectPath: "docs/a.png" });

    // Ciphertext stored inside cache must NOT contain plaintext!
    const raw = cache.inspectRawCiphertext("thr_1", d1)!;
    expect(raw).not.toBeNull();
    expect(Buffer.from(raw).toString("utf8")).not.toContain("SENSITIVE-SECRET-PLAINTEXT");

    // Decrypt returns exact original bytes
    const got = cache.get("thr_1", d1);
    expect(got?.bytes).toEqual(secret);

    // Live digest change tracking
    expect(cache.observeProjectDigest("thr_1", "docs/a.png", d1).changed).toBe(false);
    const d2 = await sha256Hex(PNG_B);
    expect(cache.observeProjectDigest("thr_1", "docs/a.png", d2).changed).toBe(true);

    // LRU eviction: add enough items to exceed 1600 byte cap
    for (let i = 0; i < 6; i++) {
      const payload = new Uint8Array(350).fill(i + 1);
      const dig = await sha256Hex(payload);
      cache.put("thr_1", dig, payload, { name: `f${i}.bin`, mime: "application/octet-stream", bytes: payload.length }, { accountId: "acc_1" });
    }
    expect(cache.bytesUsed()).toBeLessThanOrEqual(1600);
    expect(cache.get("thr_1", d1)).toBeNull(); // oldest evicted

    // Sign-out / device removal wipes account cache completely
    wipeAllPreviewCaches("acc_1");
    expect(cache.bytesUsed()).toBe(0);
    expect(cache.entryCount()).toBe(0);
    unregister();
  });
});

describe("P2.6-C unified ResourcePreviewManager (concurrency cap=2, 12-image cap, offline cache & auto-retry, fixed vs live)", () => {
  test.each(["reconnect", "unmount"])("a mounted attachment preview handles cold start and %s", async (action) => {
    let connection: ReturnType<DataSource["connection"]> = "connecting";
    const listeners = new Set<(event: DataEvent) => void>();
    const attempts: string[] = [];
    const mgr = new ResourcePreviewManager({
      source: {
        connection: () => connection,
        subscribe(listener: (event: DataEvent) => void) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        async readAttachment() {
          attempts.push(connection);
          if (connection !== "connected") throw new ProtocolError("attachment_not_synced", "fixture private value");
          return { bytes: PNG_A, name: "fixture.png", mime: "image/png" };
        },
      } as unknown as DataSource,
      isMachineOnline: () => false,
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const controller = new AbortController();
    try {
      const firstFailure = Promise.withResolvers<void>();
      const states: string[] = [];
      const result = mgr.loadRasterImage({ kind: "attachment", threadId: "thread-fixture",
        itemId: "codex:fixture-image", attachmentId: "att_fixture", name: "fixture.png" }, {
        signal: controller.signal,
        onState(state) {
          states.push(state.phase);
          if (state.phase === "error") firstFailure.resolve();
        },
      });
      await firstFailure.promise;
      expect(attempts).toEqual(["connecting"]);
      if (action === "unmount") controller.abort();
      connection = "connected";
      for (const listener of listeners) listener({ type: "connection", state: connection });
      const ready = await result;
      if (action === "reconnect") {
        expect(ready).toMatchObject({ phase: "ready", bytes: PNG_A });
        expect(attempts).toEqual(["connecting", "connected"]);
        expect(states).toEqual(["loading", "error", "loading", "ready"]);
      } else {
        expect(ready).toMatchObject({ phase: "error", code: "cancelled" });
        expect(attempts).toEqual(["connecting"]);
      }
      expect(warn.mock.calls).toEqual([["attachment_read_failed", { stage: "read", code: "attachment_not_synced" }]]);
      expect(listeners.size).toBe(0);
    } finally {
      warn.mockRestore();
      mgr.dispose();
    }
  });

  test.each(["second-ready", "both-stall", "sign-out"])("bounded generated preview handles %s", async mode => {
    const signals: AbortSignal[] = [];
    const mgr = new ResourcePreviewManager({
      source: {
        connection: () => "connected",
        async readAttachment(_thread: string, _item: string, _id: string, scope: AbortSignal) {
          signals.push(scope);
          if (signals.length === 1 || mode === "both-stall") return new Promise<never>(() => {});
          return { bytes: PNG_A, name: "poster.png", mime: "image/png" };
        },
      } as unknown as DataSource, isMachineOnline: () => true,
    });
    const image = { kind: "attachment" as const, threadId: "fixture", itemId: "tool", attachmentId: "att", name: "poster.png" };
    try {
      const pending = mgr.loadRasterImage(image, { previewDeadlineMs: 30 });
      if (mode === "sign-out") mgr.wipeForAccount();
      const result = await pending;
      expect(signals[0]!.aborted).toBe(true);
      expect(signals.length).toBe(mode === "sign-out" ? 1 : 2);
      if (mode === "second-ready") {
        expect(result).toMatchObject({ phase: "ready", bytes: PNG_A });
        expect((await mgr.loadRasterImage(image)).phase).toBe("ready");
        expect(signals).toHaveLength(2);
      } else {
        expect(result).toMatchObject({ phase: "error", retryable: true, code: mode === "sign-out" ? "cancelled" : "not_synced" });
        expect(mgr.liveHandleCount()).toBe(0);
      }
    } finally { mgr.dispose(); }
  });

  test("sign-out during local preview creation revokes the late attachment URL", async () => {
    const mgr = new ResourcePreviewManager({
      source: {
        connection: () => "connected",
        async readAttachment() { return { bytes: PNG_A, name: "fixture.png", mime: "image/png" }; },
      } as unknown as DataSource,
      isMachineOnline: () => true,
    });
    const create = URL.createObjectURL.bind(URL);
    let lateUrl: string | undefined;
    const created = spyOn(URL, "createObjectURL").mockImplementation(blob => {
      mgr.wipeForAccount();
      return lateUrl = create(blob);
    });
    const revoked = spyOn(URL, "revokeObjectURL");
    try {
      const result = await mgr.loadRasterImage({ kind: "attachment", threadId: "thread-fixture",
        itemId: "codex:fixture-image", attachmentId: "att_fixture", name: "fixture.png" });
      expect(result).toMatchObject({ phase: "error", code: "cancelled" });
      expect(lateUrl).toBeDefined();
      expect(revoked).toHaveBeenCalledWith(lateUrl!);
      expect(mgr.liveHandleCount()).toBe(0);
      expect(mgr.cache.entryCount()).toBe(0);
    } finally {
      created.mockRestore();
      revoked.mockRestore();
      mgr.dispose();
    }
  });

  test("enforces max 2 concurrent reads per machine and aborts queued items immediately when scrolled away", async () => {
    const scheduler = new MachineReadScheduler(MAX_CONCURRENT_READS_PER_MACHINE);
    let running = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    const queued: number[] = [];

    const runOne = (idx: number, signal?: AbortSignal) =>
      scheduler.schedule(
        "mach-a",
        () => new Promise<number>((resolve) => {
          running++;
          peak = Math.max(peak, running);
          resolvers.push(() => { running--; resolve(idx); });
        }),
        signal,
        () => queued.push(idx),
      );

    const p1 = runOne(1);
    const p2 = runOne(2);
    const abort3 = new AbortController();
    const p3 = runOne(3, abort3.signal);
    const p4 = runOne(4);

    expect(peak).toBe(2);
    expect(queued).toEqual([3, 4]);

    // Scroll away cancels queued item #3 before it ever starts!
    abort3.abort();
    await expect(p3).rejects.toThrow(/cancelled/i);

    resolvers.shift()!();
    resolvers.shift()!();
    await Promise.all([p1, p2]);
    // Now #4 starts and finishes
    expect(resolvers.length).toBe(1);
    resolvers.shift()!();
    expect(await p4).toBe(4);
    expect(peak).toBe(2);
  });

  test("caps auto-loading at 12 images per message (20-image message defers 13..20)", () => {
    const mgr = new ResourcePreviewManager({
      source: { connection: () => "connected" } as unknown as DataSource,
      isMachineOnline: () => true,
    });
    let autoCount = 0;
    let deferredCount = 0;
    for (let i = 1; i <= 20; i++) {
      if (mgr.claimAutoLoad("msg-long-20", `img-${i}.png`)) autoCount++;
      else deferredCount++;
    }
    expect(autoCount).toBe(MAX_AUTO_LOAD_IMAGES_PER_MESSAGE);
    expect(autoCount).toBe(12);
    expect(deferredCount).toBe(8);
    mgr.dispose();
  });

  test("live project images show 当前文件 -> 文件已更改 -> 缓存，机器离线; uncached offline retries ONCE when online; tampered digest fails", async () => {
    let online = true;
    let currentBytes = PNG_A;
    let tamperDigest = false;
    let blobCalls = 0;

    const fakeSource = {
      connection: () => "connected",
      readAttachment: async (_t: string, _i: string, id: string) => ({
        bytes: id === "att_fixed" ? PNG_A : PNG_B,
        name: "fixed.png",
        mime: "image/png",
      }),
      readProjectBlob: async (_t: string, path: string) => {
        blobCalls++;
        if (path === "missing.png") throw new ProtocolError("not_found", "File not found");
        if (path === "huge.bin") throw new ProtocolError("too_large", "File exceeds 32 MiB");
        const bytes = new Uint8Array(currentBytes);
        const digest = tamperDigest ? "0".repeat(64) : await sha256Hex(bytes);
        return { bytes, digest, truncated: false };
      },
    } as unknown as DataSource;

    const mgr = new ResourcePreviewManager({
      source: fakeSource,
      isMachineOnline: () => online,
    });

    // 1. Live project read #1 -> "当前文件"
    const r1 = await mgr.loadRasterImage({
      kind: "project", threadId: "t1", machineId: "m1", machineName: "Mac mini", path: "out/chart.png", name: "chart.png",
    });
    expect(r1.phase).toBe("ready");
    if (r1.phase === "ready") {
      expect(r1.badge).toBe("当前文件");
      expect(r1.width).toBe(1);
      expect(r1.height).toBe(1);
    }

    // 2. Source file changes on Mac mini -> re-read shows "文件已更改"
    currentBytes = PNG_B;
    const r2 = await mgr.loadRasterImage({
      kind: "project", threadId: "t1", machineId: "m1", machineName: "Mac mini", path: "out/chart.png", name: "chart.png",
    });
    expect(r2.phase).toBe("ready");
    if (r2.phase === "ready") {
      expect(r2.badge).toBe("文件已更改");
      expect(r2.width).toBe(2);
    }

    // 3. Machine goes offline -> cached live file serves "缓存，机器离线"!
    online = false;
    const rOfflineCached = await mgr.loadRasterImage({
      kind: "project", threadId: "t1", machineId: "m1", machineName: "Mac mini", path: "out/chart.png", name: "chart.png",
    });
    expect(rOfflineCached.phase).toBe("ready");
    if (rOfflineCached.phase === "ready") {
      expect(rOfflineCached.badge).toBe("缓存，机器离线");
      expect(rOfflineCached.offlineCached).toBe(true);
    }

    // 4. Fixed-version attachment still loads normally even when machine is offline!
    const rFixed = await mgr.loadRasterImage({
      kind: "attachment", threadId: "t1", itemId: "u1", attachmentId: "att_fixed", name: "fixed.png", mime: "image/png", machine: "Mac mini",
    });
    expect(rFixed.phase).toBe("ready");
    if (rFixed.phase === "ready") {
      expect(rFixed.version).toBe("fixed");
      expect(rFixed.badge).toBeUndefined();
    }

    // 5. Uncached live file while machine offline -> explicit reason + auto-retry ONCE on reconnect!
    const rOfflineUncached = await mgr.loadRasterImage({
      kind: "project", threadId: "t1", machineId: "m1", machineName: "Mac mini", path: "out/new.png", name: "new.png",
    });
    expect(rOfflineUncached).toMatchObject({
      phase: "error",
      code: "offline",
      message: "Mac mini 离线，上线后可查看",
      retryable: true,
      autoRetryOnOnline: true,
    });
    let retried = 0;
    mgr.registerOfflineRetry("m1", "out/new.png", () => { retried++; });
    online = true;
    mgr.notifyMachineOnline("m1");
    mgr.notifyMachineOnline("m1"); // second notification must NOT re-trigger
    expect(retried).toBe(1);

    // 6. Tampered digest fails with "校验不一致" and NEVER decodes
    tamperDigest = true;
    const rTampered = await mgr.loadRasterImage({
      kind: "project", threadId: "t1", machineId: "m1", machineName: "Mac mini", path: "out/tampered.png", name: "tampered.png",
    });
    expect(rTampered).toMatchObject({ phase: "error", code: "integrity", message: "校验不一致", retryable: true });
    tamperDigest = false;

    // 7. Missing file and >32 MiB error have exact distinct messages (never generic "无法预览")
    const rMissing = await mgr.loadRasterImage({
      kind: "project", threadId: "t1", machineId: "m1", machineName: "Mac mini", path: "missing.png", name: "missing.png",
    });
    expect(rMissing).toMatchObject({ phase: "error", code: "not_found", message: "文件不存在" });

    const rLarge = await mgr.loadRasterImage({
      kind: "project", threadId: "t1", machineId: "m1", machineName: "Mac mini", path: "huge.bin", name: "huge.bin",
    });
    expect(rLarge).toMatchObject({ phase: "error", code: "too_large", message: "文件太大（上限 32 MiB）" });

    expect(blobCalls).toBeGreaterThan(0);
    mgr.dispose();
  });

  test("classifyResourceError never returns generic 无法预览", () => {
    const cases = [
      new ProtocolError("offline", "offline"),
      new ProtocolError("permission_denied", "denied"),
      new ProtocolError("not_found", "missing"),
      new ProtocolError("too_large", "too big"),
      new ProtocolError("invalid", "bad hash"),
      new ProtocolError("attachment_expired", "gone"),
      new ProtocolError("attachment_not_synced", "pending"),
      new ProtocolError("unsupported_storage", "v2"),
    ];
    for (const err of cases) {
      const proj = classifyResourceError(err, { kind: "project", machineName: "Mac mini" });
      const att = classifyResourceError(err, { kind: "attachment", machineName: "Mac mini" });
      expect(proj.message).not.toBe("无法预览");
      expect(att.message).not.toBe("无法预览");
      expect(proj.message.length).toBeGreaterThan(0);
      expect(att.message.length).toBeGreaterThan(0);
    }
  });
});

// Craft a minimal valid 25-byte lossless WebP (VP8L) with given width & height
function makeMinimalVp8lWebp(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(25);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes.set([17, 0, 0, 0], 4); // size
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x4c], 12); // VP8L
  bytes.set([5, 0, 0, 0], 16); // chunk size
  bytes[20] = 0x2f; // VP8L signature byte
  const bits = (((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)) >>> 0;
  bytes[21] = bits & 0xff;
  bytes[22] = (bits >>> 8) & 0xff;
  bytes[23] = (bits >>> 16) & 0xff;
  bytes[24] = (bits >>> 24) & 0xff;
  return bytes;
}

describe("R3 Media Review Regressions (H2, H4, H5, H6, M1, M6, M7, L1-L3)", () => {
  test("R3-H2: FileCommandClient tracks pending reads per machine with a dedicated listTree lane", async () => {
    const client = new FileCommandClient(() => true);
    const makeEnv = (id: string, to: string): CommandEnvelope => ({
      v: 0,
      t: "cmd",
      id,
      to,
      from: "dev_client",
      at: Date.now(),
      cipher: "x",
      sig: "s",
    } as unknown as CommandEnvelope);

    const a1 = new AbortController();
    const a2 = new AbortController();
    const aList = new AbortController();
    const b1 = new AbortController();

    // Machine A fills both read slots (fs.readBlob x2)
    const pA1 = client.request(makeEnv("c_a1", "mach_A"), { op: "fs.readBlob", thread: "t1", path: "a.png" }, a1.signal);
    const pA2 = client.request(makeEnv("c_a2", "mach_A"), { op: "fs.readBlob", thread: "t1", path: "b.png" }, a2.signal);
    // 3rd read on Machine A fails with busy
    await expect(
      client.request(makeEnv("c_a3", "mach_A"), { op: "fs.readFile", thread: "t1", path: "c.ts" }),
    ).rejects.toMatchObject({ code: "busy" });

    // Dedicated listTree lane on Machine A STILL succeeds while 2 reads are active!
    const pAList = client.request(makeEnv("c_al1", "mach_A"), { op: "fs.listTree", thread: "t1", path: "" }, aList.signal);
    // 2nd concurrent listTree on Machine A fails with busy
    await expect(
      client.request(makeEnv("c_al2", "mach_A"), { op: "fs.listTree", thread: "t1", path: "src" }),
    ).rejects.toMatchObject({ code: "busy" });

    // Machine B has its own independent read budget (does NOT collide with Machine A!)
    const pB1 = client.request(makeEnv("c_b1", "mach_B"), { op: "fs.readBlob", thread: "t2", path: "x.png" }, b1.signal);

    // Abort all in-flight requests cleanly
    a1.abort();
    a2.abort();
    aList.abort();
    b1.abort();
    await Promise.allSettled([pA1, pA2, pAList, pB1]);
    await expect(pA1).rejects.toMatchObject({ code: "cancelled" });
    await expect(pAList).rejects.toMatchObject({ code: "cancelled" });
    await expect(pB1).rejects.toMatchObject({ code: "cancelled" });
  });

  test("R3-H4 & R3-H5: cache onEvict revokes liveHandles, liveHandle cap enforced, clearThread & wipeAccount rotate key and revoke handles", async () => {
    const revoked: string[] = [];
    const created: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let seq = 0;
    URL.createObjectURL = (() => {
      const u = `blob:test/${++seq}`;
      created.push(u);
      return u;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((u: string) => {
      revoked.push(u);
    }) as typeof URL.revokeObjectURL;

    try {
      // 1. Verify EncryptedPreviewCache.wipeAccount rotates AES key & re-seals survivors
      const standalone = new EncryptedPreviewCache(8192);
      const dA = await sha256Hex(PNG_A);
      const dB = await sha256Hex(PNG_B);
      standalone.put("t1", dA, PNG_A, { name: "a.png", mime: "image/png", bytes: PNG_A.length }, { accountId: "acc_1" });
      standalone.put("t2", dB, PNG_B, { name: "b.png", mime: "image/png", bytes: PNG_B.length }, { accountId: "acc_2" });
      const beforeRaw = standalone.inspectRawCiphertext("t2", dB)!.slice();
      standalone.wipeAccount("acc_1");
      expect(standalone.get("t1", dA)).toBeNull();
      // acc_2 entry survives and decrypts identically, with rotated key producing fresh ciphertext!
      expect(standalone.get("t2", dB)?.bytes).toEqual(PNG_B);
      const afterRaw = standalone.inspectRawCiphertext("t2", dB)!;
      expect(afterRaw).not.toEqual(beforeRaw);

      // 2. ResourcePreviewManager: small cache cap (1024 B) triggers onEvict -> revokes liveHandles immediately
      let currentAcc: string | undefined = "acc_1";
      let payloadIndex = 0;
      const payloads = Array.from({ length: 6 }, (_, i) => {
        // Valid 1x1 PNG padded with harmless trailing comment chunk bytes (~320 B each)
        const buf = new Uint8Array(PNG_A.length + 260);
        buf.set(PNG_A, 0);
        buf.fill(0x20 + i, PNG_A.length);
        return buf;
      });
      const fakeSource = {
        connection: () => "connected",
        readProjectBlob: async (_t: string, _p: string) => {
          const bytes = payloads[payloadIndex++]!;
          return { bytes, digest: await sha256Hex(bytes), truncated: false };
        },
        readAttachment: async () => ({ bytes: PNG_A, name: "a.png", mime: "image/png" }),
      } as unknown as DataSource;

      const mgr = new ResourcePreviewManager({
        source: fakeSource,
        isMachineOnline: () => true,
        cacheMaxBytes: 1024,
        accountId: () => currentAcc,
      });

      for (let i = 0; i < 5; i++) {
        const res = await mgr.loadRasterImage({
          kind: "project",
          threadId: i < 4 ? "t1" : "t2",
          machineId: "m1",
          machineName: "Mac",
          path: `p${i}.png`,
          name: `p${i}.png`,
        });
        expect(res.phase).toBe("ready");
      }
      // Cache & liveHandles stayed strictly bounded by 1024 B and evicted handles were revoked!
      expect(mgr.liveHandleTotalBytes()).toBeLessThanOrEqual(1024);
      expect(revoked.length).toBeGreaterThan(0);

      // clearThread("t1") revokes only t1 handles and leaves t2 intact
      const countBeforeClear = mgr.liveHandleCount();
      mgr.clearThread("t1");
      expect(mgr.liveHandleCount()).toBeLessThan(countBeforeClear);
      expect(mgr.cache.entryCount()).toBeGreaterThanOrEqual(1);

      // wipeAllPreviewCaches("acc_1") invokes manager wipe callback -> revokes ALL remaining liveHandles
      wipeAllPreviewCaches("acc_1");
      expect(mgr.liveHandleCount()).toBe(0);
      expect(mgr.liveHandleTotalBytes()).toBe(0);
      expect(mgr.cache.entryCount()).toBe(0);
      expect(revoked.length).toBe(created.length);
      mgr.dispose();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  test("R3-H4, R3-H6 & R3-L3: loadProjectFile routes online raster through cache (real width/height + offline fallback) and avoids double PDF transfer", async () => {
    let online = true;
    let blobCalls = 0;
    const pdfBytes = new TextEncoder().encode("%PDF-1.7\nfake huge pdf bytes");
    const pdfDigest = await sha256Hex(pdfBytes);

    const fakeSource = {
      connection: () => "connected",
      readFile: async (_t: string, path: string) => {
        if (path === "docs/big.pdf") {
          return {
            kind: "binary" as const,
            bytes: pdfBytes,
            digest: pdfDigest,
            mime: "application/pdf",
            note: "PDF 超过预览上限，请下载后查看",
          };
        }
        return { kind: "binary" as const };
      },
      readProjectBlob: async (_t: string, path: string) => {
        blobCalls++;
        if (path === "docs/wide.png") {
          return { bytes: new Uint8Array(PNG_B), digest: await sha256Hex(PNG_B), truncated: false };
        }
        throw new ProtocolError("not_found", "missing");
      },
    } as unknown as DataSource;

    const mgr = new ResourcePreviewManager({
      source: fakeSource,
      isMachineOnline: () => online,
    });

    // 1. Online raster image via loadProjectFile gets real 2x1 dimensions (not 1x1!) and caches encrypted bytes
    const onlineImg = await mgr.loadProjectFile({
      threadId: "t1",
      machineId: "m1",
      machineName: "Mac",
      path: "docs/wide.png",
    });
    expect(onlineImg.phase).toBe("ready");
    if (onlineImg.phase === "ready") {
      expect(onlineImg.preview.kind).toBe("raster");
      if (onlineImg.preview.kind === "raster") {
        expect(onlineImg.preview.width).toBe(2);
        expect(onlineImg.preview.height).toBe(1);
      }
      expect(onlineImg.ownedPreview).toBe(false); // managed by ResourcePreviewManager liveHandles
    }
    expect(blobCalls).toBe(1);

    // 2. Machine goes offline -> loadProjectFile serves cached raster image with real dimensions!
    online = false;
    const offlineImg = await mgr.loadProjectFile({
      threadId: "t1",
      machineId: "m1",
      machineName: "Mac",
      path: "docs/wide.png",
    });
    expect(offlineImg.phase).toBe("ready");
    if (offlineImg.phase === "ready") {
      expect(offlineImg.badge).toBe("缓存，机器离线");
      expect(offlineImg.preview.kind).toBe("raster");
      if (offlineImg.preview.kind === "raster") {
        expect(offlineImg.preview.width).toBe(2);
        expect(offlineImg.preview.height).toBe(1);
      }
    }

    // 3. R3-L3: Oversized/unrenderable PDF with bytes already returned by readFile does NOT call readProjectBlob again!
    online = true;
    const beforePdfBlobs = blobCalls;
    const pdfRes = await mgr.loadProjectFile({
      threadId: "t1",
      machineId: "m1",
      machineName: "Mac",
      path: "docs/big.pdf",
    });
    expect(blobCalls).toBe(beforePdfBlobs); // ZERO extra readProjectBlob transfers!
    expect(pdfRes.phase).toBe("ready");
    if (pdfRes.phase === "ready") {
      expect(pdfRes.rawBytes).toEqual(pdfBytes);
      expect(pdfRes.mime).toBe("application/pdf");
      expect(pdfRes.note).toContain("PDF");
    }
    mgr.dispose();
  });

  test("R3-M1: offline retry keys are scoped by threadId so two threads with the same path retry independently", () => {
    const mgr = new ResourcePreviewManager({
      source: { connection: () => "connected" } as unknown as DataSource,
      isMachineOnline: () => false,
    });
    let t1Hits = 0;
    let t2Hits = 0;
    mgr.registerOfflineRetry("m1", "file-panel:t1:docs/a.png", () => { t1Hits++; }, "t1");
    mgr.registerOfflineRetry("m1", "file-panel:t2:docs/a.png", () => { t2Hits++; }, "t2");
    mgr.clearThread("t1");
    mgr.notifyMachineOnline("m1");
    expect(t1Hits).toBe(0);
    expect(t2Hits).toBe(1);
    mgr.dispose();
  });

  test("R3-M6: resolveProjectImagePath rebases relative image paths against baseDir while enforcing project confinement", () => {
    const root = "/Users/alice/work/bosun";
    expect(resolveProjectImagePath("./img.png", root, { baseDir: "docs/guides" })).toEqual({
      kind: "project",
      relativePath: "docs/guides/img.png",
      name: "img.png",
    });
    expect(resolveProjectImagePath("../arch.png", root, { baseDir: "docs/guides" })).toEqual({
      kind: "project",
      relativePath: "docs/arch.png",
      name: "arch.png",
    });
    expect(resolveProjectImagePath("../../../etc/passwd", root, { baseDir: "docs/guides" })).toMatchObject({
      kind: "denied",
      reason: "outside_project",
    });
  });

  test("R3-M7: loadRasterImage preserves latestDigest when cache.put fails and evictToFit prunes orphaned projectPaths", async () => {
    // 1. Orphaned projectPaths pruned on evictToFit
    const cache = new EncryptedPreviewCache(1024);
    for (let i = 0; i < 6; i++) {
      const payload = new Uint8Array(300).fill(i + 1);
      const dig = await sha256Hex(payload);
      cache.put("t1", dig, payload, { name: `f${i}.png`, mime: "image/png", bytes: payload.length }, { projectPath: `docs/f${i}.png` });
    }
    expect(cache.entryCount()).toBeLessThan(6);
    expect(cache.projectPathCount()).toBe(cache.entryCount());
    expect(cache.getLatestForProjectPath("t1", "docs/f0.png")).toBeNull();

    // 2. When cache.put() returns false (entry > maxBytes), latestDigest is NOT overwritten to uncached digest
    const tinyPayload = PNG_A;
    const hugePayload = new Uint8Array(2048);
    hugePayload.set(PNG_B, 0); // valid 2x1 PNG padded > 1024 B cache cap
    let step = 0;
    const mgr = new ResourcePreviewManager({
      source: {
        connection: () => "connected",
        readProjectBlob: async () => {
          const bytes = step++ === 0 ? tinyPayload : hugePayload;
          return { bytes, digest: await sha256Hex(bytes), truncated: false };
        },
      } as unknown as DataSource,
      isMachineOnline: () => true,
      cacheMaxBytes: 1024,
    });
    const first = await mgr.loadRasterImage({
      kind: "project", threadId: "t1", machineId: "m1", machineName: "Mac", path: "docs/chart.png", name: "chart.png",
    });
    expect(first.phase).toBe("ready");
    const firstDigest = await sha256Hex(tinyPayload);
    expect(mgr.cache.getLatestForProjectPath("t1", "docs/chart.png")?.digest).toBe(firstDigest);

    const second = await mgr.loadRasterImage({
      kind: "project", threadId: "t1", machineId: "m1", machineName: "Mac", path: "docs/chart.png", name: "chart.png",
    });
    expect(second.phase).toBe("ready");
    if (second.phase === "ready") expect(second.badge).toBe("文件已更改");
    // Because hugePayload could not fit in cache, latestDigest MUST still point to cached firstDigest!
    expect(mgr.cache.getLatestForProjectPath("t1", "docs/chart.png")?.digest).toBe(firstDigest);
    mgr.dispose();
  });

  test("R3-L1 & R3-L2: 25-byte VP8L WebP validates and extensionOf strips ?query and #hash", () => {
    const vp8l = makeMinimalVp8lWebp(16, 12);
    expect(vp8l.length).toBe(25);
    expect(validateRasterBytes(vp8l, "icon.webp")).toEqual({
      ok: true,
      mime: "image/webp",
      width: 16,
      height: 12,
    });

    expect(extensionOf("docs/chart.png?v=2#section")).toBe("png");
    expect(extensionOf("photo.JPG#top?raw=1")).toBe("jpg");
    expect(validateRasterBytes(PNG_A, "chart.png?v=123#anchor")).toEqual({
      ok: true,
      mime: "image/png",
      width: 1,
      height: 1,
    });
  });

  test("Memory diet: default cache & live Blob handle caps are 64 MiB and evictInactive/trimTo revoke ObjectURLs promptly", async () => {
    expect(DEFAULT_PREVIEW_CACHE_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(DEFAULT_LIVE_HANDLE_MAX_BYTES).toBe(64 * 1024 * 1024);

    // EncryptedPreviewCache.trimTo evicts LRU entries down to target bytes
    const cache = new EncryptedPreviewCache();
    expect(cache.maxBytes).toBe(64 * 1024 * 1024);
    const digests: string[] = [];
    for (let i = 0; i < 4; i++) {
      const payload = new Uint8Array(400).fill(i + 1);
      const dig = await sha256Hex(payload);
      digests.push(dig);
      cache.put("t1", dig, payload, { name: `p${i}.bin`, mime: "application/octet-stream", bytes: payload.length }, { projectPath: `docs/p${i}.bin` });
    }
    const evictedCount = cache.trimTo(900);
    expect(evictedCount).toBeGreaterThanOrEqual(2);
    expect(cache.bytesUsed()).toBeLessThanOrEqual(900);
    expect(cache.get("t1", digests[0]!)).toBeNull();
    expect(cache.get("t1", digests[3]!)).not.toBeNull();
    expect(cache.projectPathCount()).toBe(cache.entryCount());

    // ResourcePreviewManager defaults to 64 MiB live handle cap and revokes URLs on evictInactive / trimTo
    const revokedUrls: string[] = [];
    const revokeSpy = spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      revokedUrls.push(url);
    });
    const mgr = new ResourcePreviewManager({
      source: {
        connection: () => "connected",
        readAttachment: async (threadId: string) => ({
          bytes: threadId === "thr-a" ? PNG_A : PNG_B,
          name: `${threadId}.png`,
          mime: "image/png",
        }),
      } as unknown as DataSource,
      isMachineOnline: () => true,
    });
    try {
      expect(mgr.maxLiveHandleBytes).toBe(64 * 1024 * 1024);
      const a = await mgr.loadRasterImage({ kind: "attachment", threadId: "thr-a", itemId: "i1", attachmentId: "a1", name: "thr-a.png" });
      const b = await mgr.loadRasterImage({ kind: "attachment", threadId: "thr-b", itemId: "i2", attachmentId: "a2", name: "thr-b.png" });
      expect(a.phase).toBe("ready");
      expect(b.phase).toBe("ready");
      expect(mgr.liveHandleCount()).toBe(2);
      const urlA = a.phase === "ready" ? (localUrl(a.local) ?? "") : "";
      const urlB = b.phase === "ready" ? (localUrl(b.local) ?? "") : "";
      expect(urlA.startsWith("blob:")).toBe(true);
      expect(urlB.startsWith("blob:")).toBe(true);

      // Switching active thread to thr-b releases thr-a's ObjectURL while keeping encrypted cache intact
      const evicted = mgr.evictInactive(new Set(["thr-b"]));
      expect(evicted).toBe(1);
      expect(mgr.liveHandleCount()).toBe(1);
      expect(revokedUrls).toContain(urlA);
      expect(revokedUrls).not.toContain(urlB);
      expect(mgr.cache.entryCount()).toBe(2);

      // trimTo(0) releases remaining active live handle
      expect(mgr.trimTo(0)).toBe(1);
      expect(mgr.liveHandleCount()).toBe(0);
      expect(mgr.liveHandleTotalBytes()).toBe(0);
      expect(revokedUrls).toContain(urlB);

      // Re-opening thr-a rebuilds a fresh ObjectURL cleanly from the encrypted cache
      const reloaded = await mgr.loadRasterImage({ kind: "attachment", threadId: "thr-a", itemId: "i1", attachmentId: "a1", name: "thr-a.png" });
      expect(reloaded.phase).toBe("ready");
      expect(mgr.liveHandleCount()).toBe(1);
    } finally {
      revokeSpy.mockRestore();
      mgr.dispose();
    }
  });
});
