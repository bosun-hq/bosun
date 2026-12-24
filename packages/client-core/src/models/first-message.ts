import { MAX_BLOB_PLAINTEXT_BYTES } from "@bosun/crypto";
import { ProtocolError } from "@bosun/protocol";
import type { PendingAttachment } from "../types.ts";

/** Title of a thread that was never named. Every client derives the same one from the first message. */
export function titleFromMessage(text: string): string {
  return [...text.trim()].slice(0, 48).join("");
}

/** Refuses files that can never be sent, before a thread is created for them. */
export function assertAttachmentsFit(attachments: readonly PendingAttachment[] | undefined): void {
  const large = attachments?.find(a => (a.blob?.size ?? 0) > MAX_BLOB_PLAINTEXT_BYTES);
  if (large) throw new ProtocolError("too_large", `附件超过 64 MB，无法发送：${large.name}`);
}
