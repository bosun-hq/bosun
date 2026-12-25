import type { PendingAttachment } from "../types.ts";
import { formatBytes } from "./format.ts";

/**
 * Shared Bosun paste threshold (`bosun-uxui/02-home-composer-statusbar.md` & `06-mobile.md`).
 * Pasted plain text exceeding 400 KB (409,600 UTF-8 bytes) converts into a `.txt` attachment.
 */
export const PASTE_TEXT_LIMIT = 400 * 1024;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatPasteFilename(now = new Date()): string {
  const y = now.getFullYear();
  const m = pad2(now.getMonth() + 1);
  const d = pad2(now.getDate());
  const h = pad2(now.getHours());
  const min = pad2(now.getMinutes());
  const s = pad2(now.getSeconds());
  return `pasted-text-${y}${m}${d}-${h}${min}${s}.txt`;
}

function nextAttachmentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `att_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** A file that a draft had when the app closed. Only its name was kept. */
export const lostAttachment = (name: string): PendingAttachment =>
  ({ id: nextAttachmentId(), name, bytes: 0, kind: "file", mime: "application/octet-stream", status: "failed", lost: true });

export type PasteTextResult =
  | { converted: false; text: string; byteLength: number }
  | { converted: true; attachment: PendingAttachment; byteLength: number; notice: string };

export function processPastedText(text: string, now = new Date()): PasteTextResult {
  const encoded = new TextEncoder().encode(text);
  const byteLength = encoded.byteLength;
  if (byteLength <= PASTE_TEXT_LIMIT) {
    return { converted: false, text, byteLength };
  }
  const name = formatPasteFilename(now);
  const blob = new Blob([encoded], { type: "text/plain;charset=utf-8" });
  const attachment: PendingAttachment = {
    id: nextAttachmentId(),
    name,
    bytes: byteLength,
    kind: "file",
    mime: "text/plain",
    status: "encrypted",
    pastedText: true,
    textContent: text,
    blob,
  };
  return {
    converted: true,
    attachment,
    byteLength,
    notice: `已将 ${formatBytes(byteLength)} 粘贴文本转为文件附件`,
  };
}

export function createPendingAttachmentFromFile(file: File | Blob, fallbackName = "attachment"): PendingAttachment {
  const name = "name" in file && typeof file.name === "string" && file.name.trim()
    ? file.name.trim()
    : fallbackName;
  const mime = file.type || "application/octet-stream";
  const isImage = mime.startsWith("image/");
  let previewUrl: string | undefined;
  if (isImage && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    try {
      previewUrl = URL.createObjectURL(file);
    } catch {
      previewUrl = undefined;
    }
  }
  return {
    id: nextAttachmentId(),
    name,
    bytes: file.size,
    kind: isImage ? "image" : "file",
    mime,
    status: "encrypted",
    blob: file,
    ...(previewUrl ? { previewUrl } : {}),
  };
}
