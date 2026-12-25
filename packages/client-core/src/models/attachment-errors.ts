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

/** Whether another try can help. */
export const canRetryRead = (error: unknown): boolean =>
  !(error instanceof ProtocolError) || !["attachment_writer_local", "unsupported_storage", "attachment_expired", "storage_unavailable"].includes(error.code);
