import { ProtocolError } from "@bosun/protocol";

export type AttachmentExporter = (name: string, bytes: Uint8Array) => Promise<boolean>;
export type AttachmentExportOutcome =
  | "saved"
  | "cancelled"
  | "unavailable"
  | "expired"
  | "not_synced"
  | "corrupted"
  | "unsupported_storage"
  | "save_failed";

/** Sanitizes a filename for saving: strips directories, control chars, dot-segments, and bounds length. */
export function sanitizeExportFilename(name: string, fallback = "attachment.bin"): string {
  const base = name.split(/[/\\]/).pop()?.trim() ?? "";
  if (!base || base === "." || base === ".." || /[\u0000-\u001f\u007f]/.test(base)) return fallback;
  const cleaned = base.replace(/^\.+/, "").trim();
  if (!cleaned) return fallback;
  const encoded = new TextEncoder().encode(cleaned);
  if (encoded.byteLength <= 200) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  const ext = dot > 0 && cleaned.length - dot <= 16 ? cleaned.slice(dot) : "";
  const stem = cleaned.slice(0, Math.max(1, 80 - ext.length));
  return `${stem}${ext}`;
}

/** Picks a non-overwriting filename by appending ` (1)`, ` (2)`, ... when `exists` returns true. */
export function uniqueExportFilename(desired: string, exists: (name: string) => boolean): string {
  const safe = sanitizeExportFilename(desired);
  if (!exists(safe)) return safe;
  const dot = safe.lastIndexOf(".");
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : "";
  for (let n = 1; n <= 9999; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!exists(candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

/** Only pass bytes from the verified attachment read to the local save dialog. Never auto-opens. */
export async function exportVerifiedAttachment(
  read: () => Promise<{ name: string; bytes: Uint8Array }>,
  save: AttachmentExporter,
  isCurrent: () => boolean,
): Promise<AttachmentExportOutcome> {
  if (!isCurrent()) return "cancelled";
  let attachment: Awaited<ReturnType<typeof read>>;
  try {
    attachment = await read();
  } catch (error) {
    if (!isCurrent()) return "cancelled";
    if (error instanceof ProtocolError) {
      if (error.code === "unsupported_storage") return "unsupported_storage";
      if (error.code === "attachment_expired") return "expired";
      if (error.code === "attachment_not_synced") return "not_synced";
      if (error.code === "attachment_corrupted") return "corrupted";
    }
    return "unavailable";
  }
  if (!isCurrent()) return "cancelled";

  try {
    return (await save(sanitizeExportFilename(attachment.name), attachment.bytes)) ? "saved" : "cancelled";
  } catch {
    return "save_failed";
  }
}
