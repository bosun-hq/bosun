import { BlobNetworkError, BlobQuotaError, BlobStorageUnavailableError } from "@bosun/crypto/blob-transfer";
import { S3ClientError } from "@bosun/crypto/s3-client";
import { ProtocolError } from "@bosun/protocol";

export interface UploadOptions {
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: number) => void) | undefined;
}

/** Files that were stored before their message, or are on their way. Each belongs to one thread, and goes there once. */
export class AttachmentUploads<R> {
  private readonly known = new WeakMap<Blob, Map<string, Promise<R>>>();

  /** Joins the upload that is there. One that failed or was cancelled starts anew. */
  start(threadId: string, file: Blob, upload: () => Promise<R>): Promise<R> {
    let threads = this.known.get(file);
    if (!threads) this.known.set(file, threads = new Map());
    const there = threads.get(threadId);
    if (there) return there;
    const started = upload();
    threads.set(threadId, started);
    started.catch(() => {
      if (threads.get(threadId) === started) threads.delete(threadId);
    });
    return started;
  }

  find(threadId: string, file: Blob): Promise<R> | undefined {
    return this.known.get(file)?.get(threadId);
  }

  forget(threadId: string, file: Blob): void {
    this.known.get(file)?.delete(threadId);
  }
}

/** Why a file could not be stored, in words. */
export function attachmentUploadError(error: unknown): unknown {
  if (error instanceof BlobQuotaError) return new ProtocolError("quota", "这个账号的附件存储已满，无法上传。");
  if (error instanceof BlobStorageUnavailableError) return new ProtocolError("unavailable", "这个服务器没有配置附件存储，无法发送附件。");
  if (error instanceof S3ClientError) return new ProtocolError("unavailable", "附件没能存进你的 S3 存储。请在“设置 → 存储”里测试连接。");
  if (error instanceof BlobNetworkError || error instanceof Error && error.message === "Blob transfer unavailable") {
    return new ProtocolError("offline", "附件上传失败，请检查网络后重试。");
  }
  return error;
}
