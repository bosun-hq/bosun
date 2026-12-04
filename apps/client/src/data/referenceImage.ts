import type { ReferenceImage } from "./types";

const signatures: Record<ReferenceImage["mime"], (bytes: string) => boolean> = {
  "image/png": (bytes) => bytes.startsWith("\x89PNG\r\n\x1a\n"),
  "image/jpeg": (bytes) => bytes.startsWith("\xff\xd8\xff"),
  "image/gif": (bytes) => bytes.startsWith("GIF87a") || bytes.startsWith("GIF89a"),
  "image/webp": (bytes) => bytes.startsWith("RIFF") && bytes.slice(8, 12) === "WEBP",
};

export function referenceImageUri({ mime, base64url }: ReferenceImage): string | null {
  if (!Object.hasOwn(signatures, mime) || typeof base64url !== "string" ||
      base64url.length > Math.ceil(64 * 1024 * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(base64url)) return null;
  const base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  try {
    const bytes = atob(padded);
    if (bytes.length > 64 * 1024 || btoa(bytes) !== padded || !signatures[mime](bytes)) return null;
    return `data:${mime};base64,${padded}`;
  } catch {
    return null;
  }
}
