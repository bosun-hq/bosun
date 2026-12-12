// Headless NSH QuickJS store regression harness covering:
// - R3-H1: store.openAttachment grouped worklog.calls lookup & fallback validateRasterBytes rejection
// - R3-H3: store.storageWarning reactively clears on source.storage change
// - R3-H4: PendingAttachment.local blob: URL revocation on remove/clear/deliver/retire/dispose
// - R3-H5: retireThread wipes ResourcePreviewManager cache & liveHandles for that thread
// - R3-H9: deterministic prepareNewThreadScope passes { thread, nonce } descriptor to startProjectThread
// - R3-M2: download & copyImage reuse cached bytes offline (0 extra reads), return explicit status, canSaveBytes/canShareImage
// - R3-M4: MAX_ATTACHMENTS=32 cap, cancelAttachmentUpload on remove, createNewThreadSession waitingUploadSend auto-send/cancel
// - R3-M5: store.openExternal exports non-raster/non-text files cleanly; openAttachment collects sibling raster gallery
import { mount, platform, signal, Text, View } from "nsh";
import { localFile, sha256Hex } from "../src/data/attachments";
import type { AttachmentStorageAvailability } from "../src/data/attachment-storage";
import type { AttachmentExporter } from "../src/data/export-attachment";
import type { S3StorageStatus, UserS3StoragePort } from "../src/data/s3-storage";
import type { DataSource } from "../src/data/source";
import type { DataEvent, PendingAttachment, ThreadSnapshot, TimelineItem } from "../src/data/types";
import { createStore } from "../src/store";
import { createNewThreadSession } from "../src/ui/mobile/newThreadSession";
import type { FakeDataSource } from "./fixtures/fake";
import { ProjectModelSource } from "./fixtures/projectModels";

const PNG_A = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);
const PNG_B = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);
const HTML_DISGUISED = new TextEncoder().encode("<!doctype html><html><script>alert(1)</script></html>");
const PDF_BIN = new TextEncoder().encode("%PDF-1.7\nhello-pdf");

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

const status = signal("running");
const detail = signal("");

async function runSuite(): Promise<void> {
  const revokedUrls: string[] = [];
  const origRevoke = typeof URL.revokeObjectURL === "function" ? URL.revokeObjectURL.bind(URL) : undefined;
  URL.revokeObjectURL = ((u: string) => {
    revokedUrls.push(u);
    origRevoke?.(u);
  }) as typeof URL.revokeObjectURL;

  try {
    let storageActive = false;
    const storageListeners = new Set<() => void>();
    const cancelledUploads: Array<{ thread: string; attachment: string }> = [];
    const readAttachmentCalls: string[] = [];
    const savedFiles: Array<{ name: string; bytes: number }> = [];
    let capturedDescriptor: { thread: string; nonce: string } | undefined;

    const fakeStorage: UserS3StoragePort = {
      status: (): S3StorageStatus => ({
        mode: storageActive ? "user_s3" : "server",
        pendingDeletes: 0,
        failedDeletes: 0,
        rotationRecommended: false,
        removedDeviceNames: [],
        canEdit: true,
        ready: true,
      }),
      knowsStorageId: (id: string) => id === "s3_1",
      subscribe: (fn: () => void) => {
        storageListeners.add(fn);
        return () => storageListeners.delete(fn);
      },
      testConnection: async () => ({ ok: true, steps: [], checkedAt: Date.now() }),
      saveConfig: async () => {},
      setEnabled: async () => {},
      deleteConfig: async () => {},
      retryDeletes: async () => ({ remaining: 0, failed: 0 }),
    };

    const groupedThread = {
      id: "t-store-r3",
      title: "Store R3 Suite",
      location: {
        machineId: "mac-mini",
        runtime: "Claude Code" as const,
        project: "demo-media",
        path: "/Users/dev/demo-media",
        model: "claude-sonnet-4-5",
        branch: "main",
        mode: "需审批" as const,
      },
      updatedAt: Date.now() + 50_000,
      badge: null,
      messageCount: 2,
      waiting: [],
      subtasks: [],
    };

    const groupedItems: TimelineItem[] = [
      {
        kind: "worklog",
        id: "w-grouped",
        toolCall: true,
        summary: "Read images",
        steps: [],
        calls: [
          {
            id: "tc-call-1",
            status: "ok",
            kind: "read",
            summary: "Read 2 images + 1 evil",
            verb: "读取",
            target: "shot1.png",
            duration: "0.1s",
            attachments: [
              { name: "shot1.png", size: `${PNG_A.length} B`, bytes: PNG_A.length, width: 1, height: 1, attachmentId: "att-g1", mime: "image/png" },
              { name: "shot2.png", size: `${PNG_B.length} B`, bytes: PNG_B.length, width: 2, height: 1, attachmentId: "att-g2", mime: "image/png" },
              { name: "evil.png", size: `${HTML_DISGUISED.length} B`, bytes: HTML_DISGUISED.length, attachmentId: "att-evil", mime: "image/png" },
              { name: "unnamed", size: `${HTML_DISGUISED.length} B`, bytes: HTML_DISGUISED.length, attachmentId: "att-evil-fallback" },
              { name: "manual.bin", size: `${PDF_BIN.length} B`, bytes: PDF_BIN.length, attachmentId: "att-bin", mime: "application/octet-stream" },
            ],
          },
        ],
      },
    ];

    const groupedSnap: ThreadSnapshot = {
      summary: groupedThread,
      run: null,
      queued: [],
      details: { pullRequests: [], servers: [], scripts: [], previousAgents: 0 },
      seq: 1,
    };

    const extraListeners = new Set<(e: DataEvent) => void>();
    const sourceEmit = (e: DataEvent) => {
      for (const fn of extraListeners) fn(e);
    };

    let online = true;
    const uploadResolvers = new Map<string, () => void>();

    class HarnessSource extends ProjectModelSource {
      readonly accountId = "acc_store_r3";
      readonly storage = fakeStorage;
      readonly commandActions = {
        createThread: async () => ({ threadId: "t-created", receipt: "r1" }),
        startProjectThread: async (
          _spec: unknown,
          _text: unknown,
          _onProgress: unknown,
          _onBound: unknown,
          _attachments: unknown,
          descriptor?: { thread: string; nonce: string },
        ) => {
          capturedDescriptor = descriptor;
          return {
            thread: descriptor?.thread ?? "t-created",
            created: true,
            message: "sent",
          };
        },
      } as unknown as NonNullable<DataSource["commandActions"]>;

      override subscribe(fn: (e: DataEvent) => void) {
        const off = super.subscribe(fn);
        extraListeners.add(fn);
        return () => {
          off();
          extraListeners.delete(fn);
        };
      }
      override connection() {
        return online ? ("connected" as const) : ("offline" as const);
      }
      override async threads() {
        return [{ ...groupedThread, seq: 1 }, ...(await super.threads())];
      }
      override async thread(id: string) {
        if (id === "t-store-r3") return groupedSnap;
        return super.thread(id);
      }
      override async timeline(id: string, limit: number, cursor?: Parameters<FakeDataSource["timeline"]>[2]) {
        if (id === "t-store-r3") {
          if (cursor) return [];
          return groupedItems.map((item, idx) => ({
            threadId: id,
            item,
            seq: idx + 1,
            position: { firstEpoch: 1, firstSeq: idx + 1, epoch: 1, seq: idx + 1 },
          }));
        }
        return super.timeline(id, limit, cursor);
      }
      attachmentStorageAvailability(): AttachmentStorageAvailability {
        return storageActive
          ? { available: true, backend: "user_s3" }
          : { available: false, reason: "not_configured", message: "未配置附件存储", settingsAction: true };
      }
      async checkAttachmentStorage(): Promise<AttachmentStorageAvailability> {
        return this.attachmentStorageAvailability();
      }
      prepareNewThreadScope(machineId: string) {
        return { thread: `thr_det_${machineId}`, nonce: "nonce_det_1" };
      }
      override async uploadAttachment(threadId: string, attachment: PendingAttachment): Promise<void> {
        const finish = () => {
          sourceEmit({
            type: "upload",
            threadId,
            attachment: {
              ...attachment,
              status: "encrypted",
              progress: 1,
              committed: { blob: `blob_${attachment.id}`, fileKey: `key_${attachment.id}`, size: attachment.bytes },
            },
          });
        };
        if (attachment.name.startsWith("slow-")) {
          await new Promise<void>((resolve) => {
            uploadResolvers.set(`${threadId}:${attachment.id}`, () => {
              finish();
              resolve();
            });
          });
          return;
        }
        queueMicrotask(finish);
      }
      cancelAttachmentUpload(threadId: string, attachmentId: string) {
        cancelledUploads.push({ thread: threadId, attachment: attachmentId });
      }
      async readAttachment(_threadId: string, _itemId: string, attachmentId: string) {
        readAttachmentCalls.push(attachmentId);
        if (attachmentId === "att-g1") return { bytes: new Uint8Array(PNG_A), name: "shot1.png", mime: "image/png" };
        if (attachmentId === "att-g2") return { bytes: new Uint8Array(PNG_B), name: "shot2.png", mime: "image/png" };
        if (attachmentId === "att-evil" || attachmentId === "att-evil-fallback") {
          return { bytes: new Uint8Array(HTML_DISGUISED), name: "evil.png", mime: "image/png" };
        }
        if (attachmentId === "att-bin") return { bytes: new Uint8Array(PDF_BIN), name: "manual.bin", mime: "application/octet-stream" };
        throw new Error("missing");
      }
      async readProjectBlob(_threadId: string, _path: string) {
        return { bytes: new Uint8Array(PNG_A), digest: await sha256Hex(PNG_A), truncated: false };
      }
    }

    let exportMode: "ok" | "cancel" | "fail" = "ok";
    const exporter: AttachmentExporter = async (name, bytes) => {
      savedFiles.push({ name, bytes: bytes.length });
      if (exportMode === "fail") throw new Error("synthetic export error");
      return exportMode === "ok";
    };

    const source = new HarnessSource({ connectDelayMs: 0 });
    const store = createStore(source, undefined, undefined, undefined, exporter);
    await store.load();
    await new Promise((r) => setTimeout(r, 40));
    store.select("t-store-r3");
    await new Promise((r) => setTimeout(r, 40));

    // --- 1. R3-H1 + R3-M5: openAttachment locates grouped worklog.calls & builds sibling gallery ---
    await store.openAttachment("tc-call-1", "att-g1");
    const lb = store.lightbox();
    assert(lb !== null, "Lightbox should open for grouped worklog call attachment");
    assert(lb.images[lb.index]?.name === "shot1.png", `Expected shot1.png, got ${lb.images[lb.index]?.name}`);
    assert(lb.images.length === 2, `Expected 2 valid sibling raster items in Lightbox gallery, got ${lb.images.length}`);
    assert(store.canSaveBytes === true, "canSaveBytes should be true with exporter");
    const isIos = platform.os === "ios";
    assert(store.canShareImage === isIos, `canShareImage should be ${isIos} on ${platform.os}`);

    // --- 2. R3-M2 + #1021: download & iOS shareImage reuse encrypted cache offline (0 extra readAttachment calls) ---
    const readsBeforeOffline = readAttachmentCalls.length;
    online = false;
    const dlRes = await store.download(lb.itemId, lb.images[lb.index]!.id);
    assert(dlRes === "saved", `Expected download offline from cache to return 'saved', got ${dlRes}`);
    assert(readAttachmentCalls.length === readsBeforeOffline, "Offline download must NOT re-fetch readAttachment");
    assert(savedFiles.some((f) => f.name === "shot1.png" && f.bytes === PNG_A.length), "Exporter should receive exact shot1.png bytes");
    if (isIos) {
      const savedBeforeShare = savedFiles.length;
      const shareRes = await store.shareImage(lb.images[lb.index]!, lb.itemId);
      assert(shareRes === "shared", `Expected iOS shareImage offline from cache to return 'shared', got ${shareRes}`);
      assert(readAttachmentCalls.length === readsBeforeOffline, "Offline shareImage must NOT re-fetch readAttachment");
      assert(savedFiles.length === savedBeforeShare + 1, "iOS shareImage should invoke exporter once");
      assert(savedFiles[savedFiles.length - 1]?.name === "shot1.png", "iOS shareImage should pass sanitized shot1.png");
      exportMode = "cancel";
      assert(await store.shareImage(lb.images[lb.index]!, lb.itemId) === "cancelled", "Cancelled iOS shareImage should return 'cancelled'");
      exportMode = "fail";
      assert(await store.shareImage(lb.images[lb.index]!, lb.itemId) === "share_failed", "Failed iOS shareImage should return 'share_failed'");
      exportMode = "ok";
    } else {
      const shareRes = await store.shareImage(lb.images[lb.index]!, lb.itemId);
      assert(shareRes === "unavailable", `Expected non-iOS shareImage to return 'unavailable', got ${shareRes}`);
    }
    online = true;
    store.closeLightbox();

    // --- 3. R3-H1: openAttachment rejects HTML-disguised-as-PNG in BOTH primary & fallback branches ---
    let evilRejected = false;
    try {
      await store.openAttachment("tc-call-1", "att-evil");
    } catch {
      evilRejected = true;
    }
    assert(evilRejected, "Primary openAttachment must reject HTML-disguised-as-PNG");
    assert(store.lightbox() === null, "Primary openAttachment must NOT open Lightbox for invalid PNG");

    let fallbackRejected = false;
    try {
      await store.openAttachment("tc-call-1", "att-evil-fallback");
    } catch {
      fallbackRejected = true;
    }
    assert(fallbackRejected, "Fallback openAttachment validateRasterBytes MUST reject HTML-disguised-as-PNG");
    assert(store.lightbox() === null, "Fallback openAttachment must NOT open Lightbox for invalid PNG");

    // --- 4. R3-M5: openExternal exports non-raster/non-text file cleanly ---
    const savedBeforeExternal = savedFiles.length;
    store.openExternal("tc-call-1", "att-bin");
    await new Promise((r) => setTimeout(r, 40));
    assert(savedFiles.length === savedBeforeExternal + 1, "openExternal should export non-raster binary attachment");
    assert(savedFiles[savedFiles.length - 1]?.name === "manual.bin", "Exported filename should be manual.bin");

    // --- 5. R3-H3: storageWarning reactively clears when source.storage activates personal S3 ---
    const availBefore = await store.checkAttachmentStorage();
    assert(!availBefore.available, "Storage should start unavailable");
    assert(store.storageWarning() !== null, "storageWarning should be set when unavailable");
    storageActive = true;
    for (const fn of storageListeners) fn();
    assert(store.storageWarning() === null, "storageWarning MUST reactively clear when personal S3 activates");

    // --- 6. R3-M4 + R3-H4: 32-attachment cap, blob: URL revocation, and cancelAttachmentUpload ---
    const batch35: PendingAttachment[] = [];
    for (let i = 0; i < 35; i++) {
      const handle = await localFile(PNG_A, "image/png");
      batch35.push({
        id: `p_${i}`,
        name: `slow-${i}.png`,
        kind: "image",
        mime: "image/png",
        bytes: PNG_A.length,
        picked: new Blob([PNG_A], { type: "image/png" }),
        local: handle,
        status: "uploading",
        progress: 0,
      });
    }
    const revokedBeforeCap = revokedUrls.length;
    store.addAttachments(batch35);
    assert(store.attachments().length === 32, `MAX_ATTACHMENTS cap must limit to 32, got ${store.attachments().length}`);
    assert(revokedUrls.length - revokedBeforeCap === 3, `3 dropped overflow attachments must revoke blob URLs, got ${revokedUrls.length - revokedBeforeCap}`);

    const toRemove = store.attachments()[0]!;
    const revokedBeforeRemove = revokedUrls.length;
    store.removeAttachment(toRemove.id);
    assert(revokedUrls.length === revokedBeforeRemove + 1, "removeAttachment must revoke local blob URL");
    assert(
      cancelledUploads.some((c) => c.thread === "t-store-r3" && c.attachment === toRemove.id),
      "removeAttachment must call cancelAttachmentUpload",
    );

    // --- 7. R3-H9 + R3-M4: deterministic newThreadScope + createNewThreadSession waitingUploadSend ---
    const slowNewLocal = await localFile(PNG_A, "image/png");
    store.addNewThreadAttachments([
      {
        id: "nt_1",
        name: "slow-first.png",
        kind: "image",
        mime: "image/png",
        bytes: PNG_A.length,
        picked: new Blob([PNG_A], { type: "image/png" }),
        local: slowNewLocal,
        status: "uploading",
        progress: 0,
      },
    ], "mac-mini");
    const session = createNewThreadSession({
      store,
      picker: {
        choice: () => ({
          kind: "project",
          project: {
            id: "prj_demo-media",
            name: "demo-media",
            machineId: "mac-mini",
            path: "/Users/dev/demo-media",
            branch: "main",
            runtimes: ["Claude Code"],
          },
        }),
        displayName: (p: { name: string }) => p.name,
        select: () => {},
        open: () => {},
      } as unknown as Parameters<typeof createNewThreadSession>[0]["picker"],
      openThread: () => {},
      navigate: () => {},
    } as unknown as Parameters<typeof createNewThreadSession>[0]);
    session.state.draft.set("hello with attachment");
    session.submit();
    assert(
      session.waitingUploadSend() !== null,
      `createNewThreadSession must set waitingUploadSend while uploading (ready=${session.ready()} conn=${store.connection()} mach=${Boolean(session.machine())} sel=${Boolean(session.selection())} open=${store.newThreadUploadsOpen()})`,
    );
    // Changing draft cancels waitingUploadSend (R3-M4)
    session.state.draft.set("edited draft");
    await new Promise((r) => setTimeout(r, 15));
    assert(session.waitingUploadSend() === null, "Editing draft must clear waitingUploadSend");
    // Re-arm waitingUploadSend, then resolve upload -> auto-sends with deterministic descriptor!
    session.submit();
    assert(session.waitingUploadSend() !== null, "Re-armed waitingUploadSend should be non-null");
    const resolver = uploadResolvers.get("thr_det_mac-mini:nt_1");
    assert(typeof resolver === "function", "New-thread upload should be scoped to deterministic thread thr_det_mac-mini");
    resolver();
    await new Promise((r) => setTimeout(r, 60));
    assert(capturedDescriptor?.thread === "thr_det_mac-mini", `Expected deterministic descriptor thr_det_mac-mini, got ${capturedDescriptor?.thread}`);
    assert(capturedDescriptor?.nonce === "nonce_det_1", "Expected deterministic nonce_det_1");

    // --- 8. R3-H5: retireThread clears ResourcePreviewManager cache & liveHandles for that thread ---
    assert(store.resources.liveHandleCount() > 0, "Expected cached liveHandles for t-store-r3 before retire");
    sourceEmit({ type: "thread-deleted", threadId: "t-store-r3" });
    await new Promise((r) => setTimeout(r, 25));
    assert(store.resources.liveHandleCount() === 0, "retireThread must revoke all liveHandles for removed thread");
    assert(store.resources.cache.entryCount() === 0, "retireThread must clear preview cache entries for removed thread");

    // --- 9. store without exporter has canSaveBytes = false and canShareImage = false ---
    const storeNoExport = createStore(source);
    assert(storeNoExport.canSaveBytes === false, "canSaveBytes must be false without attachmentExporter");
    assert(storeNoExport.canShareImage === false, "canShareImage must be false without attachmentExporter");
    assert(await storeNoExport.shareImage({ id: "att-g1", name: "shot1.png", width: 1, height: 1, bytes: PNG_A.length }) === "unavailable", "shareImage must return unavailable without attachmentExporter");
    storeNoExport.dispose();

    store.dispose();
    status.set("PASS");
    detail.set("all-9-store-checks-passed");
  } catch (err) {
    status.set("FAIL");
    detail.set(err instanceof Error ? `${err.message} | ${err.stack ?? ""}` : String(err));
  } finally {
    if (origRevoke) URL.revokeObjectURL = origRevoke;
  }
}

void runSuite();

mount(() => (
  <View class="h-full w-full p-4">
    <View testID="store-suite-status"><Text>{status()}</Text></View>
    <Text testID="store-suite-detail">{detail()}</Text>
  </View>
));
