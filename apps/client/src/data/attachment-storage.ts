import type { BlobReference } from "@bosun/crypto";
import {
  BlobIntegrityError,
  BlobNetworkError,
  BlobNotFoundError,
  BlobQuotaError,
  BlobStorageUnavailableError,
  type BlobReadStage,
} from "@bosun/crypto/blob-transfer";
import { S3ClientError } from "@bosun/crypto/s3-client";
import { ProtocolError } from "@bosun/protocol";
import { localFile } from "./attachments";
import type { PendingAttachment } from "./types";

export const ATTACHMENT_MAX_IMAGE_BYTES = 10_000_000;
export const ATTACHMENT_MAX_FILE_BYTES = 50_000_000;
export const MAX_ATTACHMENTS = 32;

export type AttachmentStorageAvailability =
  | { available: true; backend: "user_s3" | "local" | "server" }
  | {
      available: false;
      reason: "not_configured" | "paused" | "unsupported" | "offline";
      message: string;
      settingsAction?: true;
    };

export type AttachmentReadErrorCode =
  | "attachment_expired"
  | "attachment_not_synced"
  | "attachment_writer_local"
  | "attachment_corrupted"
  | "unsupported_storage"
  | "storage_unavailable";

export interface AttachmentReadErrorInfo {
  code: AttachmentReadErrorCode;
  message: string;
  retryable: boolean;
}

export type AttachmentReadStage = "record" | "session" | "external_s3" | "writer_local" | BlobReadStage;

export type WriterLocalAttachmentReader = (input: {
  account: string;
  relay: string;
  writer: string;
  reference: BlobReference;
}, signal: AbortSignal) => Promise<Uint8Array | null>;

/** The closed diagnostic fields are safe to log. Never wrap a storage URL or error message. */
export class AttachmentReadFailure extends ProtocolError {
  constructor(info: AttachmentReadErrorInfo, readonly stage: AttachmentReadStage, readonly connectionChanged: boolean) {
    super(info.code, info.message);
  }
}

export function attachmentSizeLimitMessage(kind: "image" | "file"): string {
  return kind === "image"
    ? "文件太大（图片上限 10 MB）"
    : "文件太大（文件上限 50 MB）";
}

export function classifyUploadError(error: unknown): string {
  if (error instanceof BlobQuotaError) return "存储额度已满";
  if (error instanceof BlobStorageUnavailableError) return "未配置附件存储";
  if (error instanceof BlobNetworkError) return "网络已断开";
  if (error instanceof BlobIntegrityError) return "校验不一致";
  if (error instanceof S3ClientError) {
    if (error.code === "integrity_failed") return "校验不一致";
    if (error.code === "network_error" || error.code === "timeout" || error.code === "aborted") return "网络已断开";
    return error.message;
  }
  if (error instanceof ProtocolError) {
    switch (error.code) {
      case "storage_unavailable": return "未配置附件存储";
      case "quota": return "存储额度已满";
      case "offline":
      case "not_sent":
      case "cancelled": return "网络已断开";
      case "integrity": return "校验不一致";
      case "too_large": return "文件太大（图片上限 10 MB / 文件上限 50 MB）";
      default: return error.message || "附件上传失败";
    }
  }
  if (error instanceof Error && error.message === "too_large_image") {
    return attachmentSizeLimitMessage("image");
  }
  if (error instanceof Error && error.message === "too_large_file") {
    return attachmentSizeLimitMessage("file");
  }
  if (error instanceof Error && error.message === "unreadable") {
    return "无法读取文件";
  }
  return "附件上传失败";
}

export function classifyReadAttachmentError(error: unknown): AttachmentReadErrorInfo {
  if (error instanceof ProtocolError) {
    switch (error.code) {
      case "attachment_writer_local":
        return { code: "attachment_writer_local", message: "仅保存在生成它的设备上", retryable: false };
      case "unsupported_storage":
        return { code: "unsupported_storage", message: "需要更新 Bosun", retryable: false };
      case "attachment_expired":
      case "not_found":
      case "expired":
        return { code: "attachment_expired", message: "附件已过期", retryable: false };
      case "attachment_corrupted":
      case "integrity":
      case "invalid":
      case "conflict":
        return { code: "attachment_corrupted", message: "校验失败（内容不一致）", retryable: true };
      case "storage_unavailable":
        return { code: "storage_unavailable", message: "未配置附件存储", retryable: false };
      case "attachment_not_synced":
      case "offline":
      case "not_sent":
      case "unavailable":
      default:
        return { code: "attachment_not_synced", message: "还没同步到这台设备", retryable: true };
    }
  }
  if (error instanceof BlobNotFoundError) {
    return { code: "attachment_expired", message: "附件已过期", retryable: false };
  }
  if (error instanceof BlobIntegrityError) {
    return { code: "attachment_corrupted", message: "校验失败（内容不一致）", retryable: true };
  }
  if (error instanceof BlobStorageUnavailableError) {
    return { code: "storage_unavailable", message: "未配置附件存储", retryable: false };
  }
  if (error instanceof BlobNetworkError) {
    return { code: "attachment_not_synced", message: "还没同步到这台设备", retryable: true };
  }
  if (error instanceof S3ClientError) {
    if (error.code === "object_not_found" || error.code === "bucket_not_found") {
      return { code: "attachment_expired", message: "附件已过期", retryable: false };
    }
    if (error.code === "integrity_failed") {
      return { code: "attachment_corrupted", message: "校验失败（内容不一致）", retryable: true };
    }
    return { code: "attachment_not_synced", message: "还没同步到这台设备", retryable: true };
  }
  return { code: "attachment_not_synced", message: "还没同步到这台设备", retryable: true };
}

export type PickedFileEntry = {
  name: string;
  type: string;
  size: number;
  file: Blob | null;
};

/** Files pasted into a composer (a screenshot, an image copied from a page): the same entries as picked files,
 * named after their type when the clipboard gave no name. */
export function pastedFileEntries(files: readonly Blob[]): PickedFileEntry[] {
  return files.map((file) => {
    const name = typeof (file as { name?: unknown }).name === "string" ? (file as File).name.trim() : "";
    const ext = file.type.startsWith("image/") ? file.type.slice("image/".length).split(/[+;]/)[0] : "";
    return { name: name || (ext ? `image.${ext}` : "image"), type: file.type, size: file.size, file };
  });
}

/**
 * Converts picked/pasted/dropped files into PendingAttachments with explicit per-file size validation
 * and verified local blob thumbnails for images.
 */
export async function pendingFromPickedFiles(
  picked: readonly PickedFileEntry[],
  stamp = Date.now(),
): Promise<PendingAttachment[]> {
  const list: PendingAttachment[] = [];
  for (const [i, f] of picked.entries()) {
    const isImage = f.type.startsWith("image/");
    const kind: "image" | "file" = isImage ? "image" : "file";
    const limit = isImage ? ATTACHMENT_MAX_IMAGE_BYTES : ATTACHMENT_MAX_FILE_BYTES;
    if (!f.file) {
      list.push({
        id: `pa-${stamp}-${i}`,
        name: f.name,
        bytes: f.size,
        kind,
        mime: f.type || "application/octet-stream",
        status: "failed",
        error: "无法读取文件",
      });
      continue;
    }
    if (!Number.isSafeInteger(f.size) || f.size > limit) {
      list.push({
        id: `pa-${stamp}-${i}`,
        name: f.name,
        bytes: f.size,
        kind,
        mime: f.type || "application/octet-stream",
        status: "failed",
        error: attachmentSizeLimitMessage(kind),
      });
      continue;
    }
    let local;
    if (isImage) {
      try {
        local = await localFile(new Uint8Array(await f.file.arrayBuffer()), f.type);
      } catch {
        // Fall through without local preview; upload still reads bytes.
      }
    }
    list.push({
      id: `pa-${stamp}-${i}`,
      name: f.name,
      bytes: f.size,
      kind,
      mime: f.type || "application/octet-stream",
      status: "uploading",
      progress: 0,
      picked: f.file,
      ...(local && { local }),
    });
  }
  return list;
}
