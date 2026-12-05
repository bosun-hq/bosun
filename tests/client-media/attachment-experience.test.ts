import { describe, expect, test } from "bun:test";
import {
  BlobIntegrityError,
  BlobNetworkError,
  BlobNotFoundError,
  BlobQuotaError,
  BlobStorageUnavailableError,
  BlobTransfer,
  ThreadBlobTransfers,
} from "@bosun/crypto/blob-transfer";
import { sealBlob } from "@bosun/crypto";
import { S3ClientError } from "@bosun/crypto/s3-client";
import { ProtocolError } from "@bosun/protocol";
import {
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_IMAGE_BYTES,
  classifyReadAttachmentError,
  classifyUploadError,
  pastedFileEntries,
  pendingFromPickedFiles,
} from "../../apps/client/src/data/attachment-storage";
import {
  exportVerifiedAttachment,
  sanitizeExportFilename,
  uniqueExportFilename,
} from "../../apps/client/src/data/export-attachment";
import { firstMessageCommand, FirstMessageJournal } from "../../apps/client/src/commands/first-message-journal";
import { createAccount, createDevice, threadIdOf } from "@bosun/identity";
import { b64u } from "@bosun/protocol";

describe("P2.6-A: BlobTransfer storage pre-check, granular progress, and typed errors", () => {
  test("probeStorageAvailable detects server without S3_BUCKET via unknown_type without hanging", async () => {
    const sent: Record<string, unknown>[] = [];
    const transfer = new BlobTransfer("wss://relay.test/ws", (msg) => {
      sent.push(msg);
      // Matches apps/account/src/server.ts:1734 when blobs is not configured (no `id` field!)
      queueMicrotask(() => transfer.receive({ v: 0, t: "error", code: "unknown_type" }));
      return true;
    });
    expect(transfer.storageAvailability()).toBe("unknown");
    const result = await transfer.probeStorageAvailable();
    expect(result).toBe("unavailable");
    expect(transfer.storageAvailability()).toBe("unavailable");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.t).toBe("blob_touch");
    expect(sent[0]?.blobs).toEqual([]);
    // Second call uses cached refusal without another RPC
    expect(await transfer.probeStorageAvailable()).toBe("unavailable");
    expect(sent).toHaveLength(1);
  });

  test("probeStorageAvailable detects server with S3_BUCKET via blob_touched", async () => {
    const transfer = new BlobTransfer("wss://relay.test/ws", (msg) => {
      queueMicrotask(() => transfer.receive({ v: 0, t: "blob_touched", id: msg.id, blobs: [] }));
      return true;
    });
    expect(await transfer.probeStorageAvailable()).toBe("available");
    expect(transfer.storageAvailability()).toBe("available");
  });

  test("blob_put refusal caches unavailable and throws BlobStorageUnavailableError (R3-H3)", async () => {
    const sent: Record<string, unknown>[] = [];
    const transfers = new ThreadBlobTransfers(
      "wss://relay.test/ws",
      (msg) => {
        sent.push(msg);
        queueMicrotask(() =>
          transfers.receive({ v: 0, t: "rejected", id: msg.id, code: "storage_unavailable" }),
        );
        return true;
      },
      () => false,
    );
    await expect(transfers.upload(null, new Uint8Array([1, 2, 3]))).rejects.toBeInstanceOf(BlobStorageUnavailableError);
    expect(transfers.storageAvailability()).toBe("unavailable");
    // Subsequent upload fails fast without another RPC while unavailable
    await expect(transfers.upload(null, new Uint8Array([4, 5, 6]))).rejects.toBeInstanceOf(BlobStorageUnavailableError);
    expect(sent).toHaveLength(1);
  });

  test("R3-H3: untagged unknown_type does not break concurrent upload completion; transient unavailable does not poison; disconnect & reset restore unknown", async () => {
    let capturedPut: Record<string, unknown> | undefined;
    const transfer = new BlobTransfer(
      "wss://relay.test/ws",
      (msg) => {
        if (msg.t === "blob_put") capturedPut = msg;
        return true;
      },
    );
    const uploadPromise = transfer.upload(new Uint8Array([1, 2, 3, 4]));
    await Promise.resolve();
    expect(capturedPut?.t).toBe("blob_put");
    // Unrelated untagged unknown_type MUST NOT be swallowed during blob_put
    expect(transfer.receive({ v: 0, t: "error", code: "unknown_type" })).toBe(false);
    expect(transfer.storageAvailability()).toBe("unknown");
    // Reply to the still-pending blob_put with blob_exists -> upload completes cleanly!
    expect(
      transfer.receive({ v: 0, t: "blob_exists", id: capturedPut!.id, blob: capturedPut!.blob }),
    ).toBe(true);
    const ref = await uploadPromise;
    expect(ref.blob).toBe(capturedPut!.blob);
    expect(transfer.storageAvailability()).toBe("available");

    // Transient tagged rejected { code: "unavailable" } must NOT poison storageState
    const transient = new BlobTransfer("wss://relay.test/ws", (msg) => {
      queueMicrotask(() => transient.receive({ v: 0, t: "rejected", id: msg.id, code: "unavailable" }));
      return true;
    });
    await expect(transient.upload(new Uint8Array([5, 6]))).rejects.toThrow("Blob transfer unavailable");
    expect(transient.storageAvailability()).toBe("unknown");

    // Probe unavailability IS reset by disconnect() and resetStorageAvailability()
    let failProbe = true;
    const probeTransfer = new BlobTransfer("wss://relay.test/ws", (msg) => {
      queueMicrotask(() => {
        if (failProbe) probeTransfer.receive({ v: 0, t: "error", code: "unknown_type" });
        else probeTransfer.receive({ v: 0, t: "blob_touched", id: msg.id, blobs: [] });
      });
      return true;
    });
    expect(await probeTransfer.probeStorageAvailable()).toBe("unavailable");
    expect(probeTransfer.storageAvailability()).toBe("unavailable");
    probeTransfer.disconnect();
    expect(probeTransfer.storageAvailability()).toBe("unknown");
    failProbe = false;
    expect(await probeTransfer.probeStorageAvailable()).toBe("available");
    probeTransfer.resetStorageAvailability();
    expect(probeTransfer.storageAvailability()).toBe("unknown");
  });

  test("upload reports granular progress and disconnect rejects with BlobNetworkError (never stuck)", async () => {
    const progresses: number[] = [];
    const transfer = new BlobTransfer("wss://relay.test/ws", () => true);
    const pending = transfer.upload(new Uint8Array([1, 2, 3]), {
      onProgress: (p) => progresses.push(p),
    });
    transfer.disconnect();
    await expect(pending).rejects.toBeInstanceOf(BlobNetworkError);
    expect(progresses.length).toBeGreaterThanOrEqual(1);
  });

  test("download distinguishes BlobNotFoundError (expired) vs BlobIntegrityError (tampered) vs BlobNetworkError", async () => {
    const data = new TextEncoder().encode("integrity test bytes");
    const { reference, ciphertext } = sealBlob(data);
    const tampered = ciphertext.slice();
    tampered[tampered.length - 1] ^= 0xff;

    let mode: "not_found" | "tampered" | "network" = "not_found";
    const transfer = new BlobTransfer("wss://relay.test/ws", (msg) => {
      if (mode === "not_found") {
        queueMicrotask(() => transfer.receive({ v: 0, t: "rejected", id: msg.id, code: "not_found" }));
      } else {
        queueMicrotask(() =>
          transfer.receive({
            v: 0,
            t: "blob_get_url",
            id: msg.id,
            blob: reference.blob,
            url: "https://objects.test/blob",
            expiresAt: Date.now() + 60_000,
          }),
        );
      }
      return true;
    }, (async () => {
      if (mode === "network") throw new Error("socket closed");
      return new Response(tampered);
    }) as typeof fetch);

    await expect(transfer.download(reference)).rejects.toBeInstanceOf(BlobNotFoundError);
    mode = "tampered";
    await expect(transfer.download(reference)).rejects.toBeInstanceOf(BlobIntegrityError);
    mode = "network";
    await expect(transfer.download(reference)).rejects.toBeInstanceOf(BlobNetworkError);
  });
});

describe("P2.6-A: Explicit Chinese error classification & file validation", () => {
  test("upload errors map to distinct, user-actionable Chinese messages", () => {
    expect(classifyUploadError(new BlobQuotaError())).toBe("存储额度已满");
    expect(classifyUploadError(new BlobStorageUnavailableError())).toBe("未配置附件存储");
    expect(classifyUploadError(new BlobNetworkError())).toBe("网络已断开");
    expect(classifyUploadError(new BlobIntegrityError())).toBe("校验不一致");
    expect(classifyUploadError(new S3ClientError("integrity_failed", "bad"))).toBe("校验不一致");
    expect(classifyUploadError(new S3ClientError("network_error", "offline"))).toBe("网络已断开");
  });

  test("read attachment errors split into exact states without generic fallback", () => {
    expect(classifyReadAttachmentError(new BlobNotFoundError())).toEqual({
      code: "attachment_expired",
      message: "附件已过期",
      retryable: false,
    });
    expect(classifyReadAttachmentError(new BlobIntegrityError())).toEqual({
      code: "attachment_corrupted",
      message: "校验失败（内容不一致）",
      retryable: true,
    });
    expect(classifyReadAttachmentError(new BlobNetworkError())).toEqual({
      code: "attachment_not_synced",
      message: "还没同步到这台设备",
      retryable: true,
    });
    expect(classifyReadAttachmentError(new ProtocolError("unsupported_storage", "需要更新 Bosun"))).toEqual({
      code: "unsupported_storage",
      message: "需要更新 Bosun",
      retryable: false,
    });
  });

  test("pendingFromPickedFiles validates 10 MB image and 50 MB file limits explicitly", async () => {
    const okFile = new Blob([new Uint8Array([1, 2, 3])], { type: "text/plain" });
    const list = await pendingFromPickedFiles([
      { name: "huge.png", type: "image/png", size: ATTACHMENT_MAX_IMAGE_BYTES + 1, file: okFile },
      { name: "huge.zip", type: "application/zip", size: ATTACHMENT_MAX_FILE_BYTES + 1, file: okFile },
      { name: "missing.txt", type: "text/plain", size: 10, file: null },
      { name: "notes.txt", type: "text/plain", size: 3, file: okFile },
    ], 1000);
    expect(list[0]).toMatchObject({ status: "failed", error: "文件太大（图片上限 10 MB）" });
    expect(list[1]).toMatchObject({ status: "failed", error: "文件太大（文件上限 50 MB）" });
    expect(list[2]).toMatchObject({ status: "failed", error: "无法读取文件" });
    expect(list[3]).toMatchObject({ status: "uploading", progress: 0 });
  });

  test("pasted files become the same entries as picked ones, named after their type when the clipboard gave no name", async () => {
    const shot = new File([new Uint8Array([1, 2, 3])], "", { type: "image/png" });
    const named = new File([new Uint8Array([4, 5])], "  notes.txt ", { type: "text/plain" });
    const svg = new Blob([new Uint8Array([6])], { type: "image/svg+xml" });
    const bare = new Blob([new Uint8Array([7])]);
    const entries = pastedFileEntries([shot, named, svg, bare]);
    expect(entries.map((e) => e.name)).toEqual(["image.png", "notes.txt", "image.svg", "image"]);
    expect(entries[0]).toMatchObject({ type: "image/png", size: 3, file: shot });
    // Pasted files go through the same size caps as picked ones.
    const huge = { ...entries[1]!, size: ATTACHMENT_MAX_FILE_BYTES + 1 };
    const list = await pendingFromPickedFiles([entries[1]!, huge], 1000);
    expect(list[0]).toMatchObject({ name: "notes.txt", status: "uploading" });
    expect(list[1]).toMatchObject({ status: "failed", error: "文件太大（文件上限 50 MB）" });
  });

  test("exportVerifiedAttachment maps split ProtocolError codes and sanitizes filenames", async () => {
    expect(sanitizeExportFilename("../../evil/path/report.pdf")).toBe("report.pdf");
    expect(sanitizeExportFilename("..")).toBe("attachment.bin");
    expect(uniqueExportFilename("shot.png", (n) => n === "shot.png" || n === "shot (1).png")).toBe("shot (2).png");

    expect(
      await exportVerifiedAttachment(
        async () => { throw new ProtocolError("attachment_expired", "附件已过期"); },
        async () => true,
        () => true,
      ),
    ).toBe("expired");
    expect(
      await exportVerifiedAttachment(
        async () => { throw new ProtocolError("attachment_corrupted", "校验失败（内容不一致）"); },
        async () => true,
        () => true,
      ),
    ).toBe("corrupted");
    expect(
      await exportVerifiedAttachment(
        async () => { throw new ProtocolError("attachment_not_synced", "还没同步到这台设备"); },
        async () => true,
        () => true,
      ),
    ).toBe("not_synced");
  });
});

describe("P2.6-A: FirstMessageJournal carries attachments on new-thread first message", () => {
  test("journals, reloads, and emits send command with verified attachments (including attachment-only)", async () => {
    const settings = new Map<string, unknown>();
    const bridge = {
      getSetting: async (_a: string | null, key: string) => settings.get(key) ?? null,
      setSetting: async (_a: string | null, key: string, value: unknown) => { settings.set(key, value); },
    };
    const { keys: acct } = createAccount();
    const machine = createDevice("machine");
    const client = createDevice("client");
    const nonce = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const thread = threadIdOf({ account: acct.account, writer: machine.device, nonce });
    const { reference } = sealBlob(new TextEncoder().encode("first-message-image"));
    const attachments = [{
      id: "pa-1",
      name: "screenshot.png",
      mime: "image/png",
      size: reference.size,
      blob: reference.blob,
      fileKey: reference.fileKey,
    }];
    const journal = new FirstMessageJournal(bridge, { account: acct.account, deviceId: client.device });
    const entry = await journal.prepare({
      machineId: machine.device,
      projectId: null,
      runtime: "claude",
      mode: "approval_required",
      thread,
      nonce,
      text: "",
      attachments,
      createId: `cmd_${"a".repeat(32)}`,
      sendId: `cmd_${"b".repeat(32)}`,
    });
    expect(entry.attachments).toEqual(attachments);
    const listed = await journal.list();
    expect(listed).toHaveLength(1);
    const sendCmd = firstMessageCommand({ ...listed[0]!, phase: "send" });
    expect(sendCmd?.body).toMatchObject({
      op: "send",
      thread,
      text: "",
      delivery: "new",
      attachments,
    });
  });
});
