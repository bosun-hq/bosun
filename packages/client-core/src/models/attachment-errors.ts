import {
  BlobIntegrityError, BlobNetworkError, BlobNotFoundError, BlobStorageUnavailableError,
} from "@bosun/crypto/blob-transfer";
import { S3ClientError } from "@bosun/crypto/s3-client";
import { ProtocolError } from "@bosun/protocol";

const words = {
  attachment_writer_local: "仅保存在生成它的设备上",
  unsupported_storage: "需要更新 Bosun",
  attachment_expired: "附件已过期",
  attachment_corrupted: "校验失败（内容不一致）",
  storage_unavailable: "未配置附件存储",
  attachment_not_synced: "还没同步到这台设备",
  attachment_waits_for_machine: "仅保存在原机上，原机上线后可查看",
  attachment_waits_without_storage: "服务器未配置附件存储，原机上线后可查看",
} as const;

export type AttachmentReadCode = keyof typeof words;

function codeOf(error: unknown): AttachmentReadCode {
  if (error instanceof BlobNotFoundError) return "attachment_expired";
  if (error instanceof BlobIntegrityError) return "attachment_corrupted";
  if (error instanceof BlobStorageUnavailableError) return "storage_unavailable";
  if (error instanceof BlobNetworkError) return "attachment_not_synced";
  if (error instanceof S3ClientError) {
    if (error.code === "object_not_found" || error.code === "bucket_not_found") return "attachment_expired";
    return error.code === "integrity_failed" ? "attachment_corrupted" : "attachment_not_synced";
  }
  if (error instanceof ProtocolError) {
    if (Object.hasOwn(words, error.code)) return error.code as AttachmentReadCode;
    if (error.code === "not_found" || error.code === "expired") return "attachment_expired";
    if (error.code === "integrity" || error.code === "invalid" || error.code === "conflict") return "attachment_corrupted";
  }
  return "attachment_not_synced";
}

/** Why a file of a message could not be read, in words. */
export function attachmentReadError(error: unknown): ProtocolError {
  const code = codeOf(error);
  return new ProtocolError(code, words[code]);
}

/** The storage keeps a file for this long after somebody last read it. */
const KEPT_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Reads a file of a message from the storage of the account, or else from the machine that has the thread. `at` is
 * when the message was written. Without `machine`, the one that has the thread cannot hand out files.
 */
export async function readStoredOrKept({ at, writerLocal, storage, machine, now = Date.now() }: {
  at: number; writerLocal: boolean; now?: number;
  storage: () => Promise<Uint8Array>;
  machine?: { online: boolean; read: () => Promise<Uint8Array> } | undefined;
}): Promise<Uint8Array> {
  let missing: AttachmentReadCode;
  try {
    return await storage();
  } catch (error) {
    missing = codeOf(error);
  }
  const refused = (code: AttachmentReadCode) => attachmentReadError(new ProtocolError(code, ""));
  if (missing === "unsupported_storage") throw refused(missing);
  if (!machine) throw refused(writerLocal ? "attachment_writer_local" : missing);
  if (machine.online) {
    try {
      return await machine.read();
    } catch (error) {
      const gone = error instanceof ProtocolError && error.code === "not_found";
      throw refused(!gone ? "attachment_not_synced" : writerLocal ? "attachment_expired" : missing);
    }
  }
  if (missing === "storage_unavailable") throw refused("attachment_waits_without_storage");
  const old = missing === "attachment_expired" && !writerLocal && now - at > KEPT_MS;
  throw refused(old || missing === "attachment_corrupted" || missing === "attachment_not_synced" && !writerLocal
    ? missing : "attachment_waits_for_machine");
}

/** Whether another try can help. */
export const canRetryRead = (error: unknown): boolean =>
  !(error instanceof ProtocolError) || !["attachment_writer_local", "unsupported_storage", "attachment_expired", "storage_unavailable"].includes(error.code);
