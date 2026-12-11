// Extracts, validates, and seals images emitted by runtime tool results (Claude Read/screenshots/MCP,
// Codex imageView/imageGeneration/MCP/dynamic tools) as fixed-version encrypted thread attachments.
// Never dumps raw base64 into timeline text, never trusts file extensions, never escapes project root.
import { sha256, type BlobReference } from "@bosun/crypto";
// Bun has no directory-relative openat/readSync on held descriptors; used for O_NOFOLLOW bounded reads.
import { closeSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute, sep } from "node:path";
import { classifyApprovalPath } from "../approval-path-policy.ts";
import { openBelow, openProjectRoot, regularFileSize } from "../files/descriptor.ts";
import type { DirectoryIdentity } from "../terminal/cwd.ts";
import { deniedProjectComponent } from "../files/path-policy.ts";
import type { AttachmentMeta, ImageMime } from "./types.ts";

export const MAX_TOOL_IMAGE_BYTES = 10_000_000;
export const MAX_TOOL_IMAGE_PIXELS = 100_000_000;
export const MAX_TOOL_IMAGE_DIMENSION = 32_768;
export const MAX_TOOL_GIF_FRAMES = 600;
export const MAX_TOOL_GIF_TOTAL_PIXELS = 400_000_000;
export const MAX_TOOL_IMAGES_PER_RESULT = 12;

export interface VerifiedRasterImage {
  mime: ImageMime;
  width: number;
  height: number;
}

export interface ExtractedImage {
  bytes: Uint8Array;
  name: string;
  mime: ImageMime;
  width: number;
  height: number;
}

const MIME_EXT: Record<ImageMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function matchesAt(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (bytes.length < offset + expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (bytes[offset + i] !== expected[i]) return false;
  }
  return true;
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function u16be(b: Uint8Array, off: number): number { return ((b[off]! << 8) | b[off + 1]!) >>> 0; }
function u16le(b: Uint8Array, off: number): number { return (b[off]! | (b[off + 1]! << 8)) >>> 0; }
function u32be(b: Uint8Array, off: number): number {
  return (((b[off]! << 24) >>> 0) | (b[off + 1]! << 16) | (b[off + 2]! << 8) | b[off + 3]!) >>> 0;
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) { i++; continue; }
    while (i < bytes.length && bytes[i] === 0xff) i++;
    if (i >= bytes.length) break;
    const marker = bytes[i++]!;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 1 >= bytes.length) break;
    const length = u16be(bytes, i);
    if (length < 2 || i + length > bytes.length) break;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (i + 6 >= bytes.length) break;
      const height = u16be(bytes, i + 3);
      const width = u16be(bytes, i + 5);
      if (width > 0 && height > 0) return { width, height };
      return undefined;
    }
    i += length;
  }
  return undefined;
}

function webpDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 25) return undefined;
  if (asciiAt(bytes, 12, "VP8 ")) {
    if (bytes.length < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined;
    const width = u16le(bytes, 26) & 0x3fff;
    const height = u16le(bytes, 28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (asciiAt(bytes, 12, "VP8L")) {
    if (bytes[20] !== 0x2f) return undefined;
    const bits = (bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)) >>> 0;
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (asciiAt(bytes, 12, "VP8X")) {
    if (bytes.length < 30) return undefined;
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  return undefined;
}

/** Counts GIF image descriptors safely (bounded scan, stops once cap+1 is reached). */
function countGifFrames(bytes: Uint8Array, limit = MAX_TOOL_GIF_FRAMES + 1): number {
  if (bytes.length < 13) return 0;
  let pos = 13;
  const packed = bytes[10]!;
  if ((packed & 0x80) !== 0) {
    pos += 3 * (1 << ((packed & 0x07) + 1));
  }
  let frames = 0;
  while (pos < bytes.length && frames < limit) {
    const intro = bytes[pos++]!;
    if (intro === 0x3b) break; // trailer
    if (intro === 0x2c) {
      if (pos + 9 > bytes.length) break;
      const imgPacked = bytes[pos + 8]!;
      pos += 9;
      if ((imgPacked & 0x80) !== 0) {
        pos += 3 * (1 << ((imgPacked & 0x07) + 1));
      }
      if (pos >= bytes.length) break;
      pos += 1; // LZW minimum code size
      while (pos < bytes.length) {
        const subLen = bytes[pos++]!;
        if (subLen === 0) break;
        pos += subLen;
      }
      frames++;
    } else if (intro === 0x21) {
      if (pos >= bytes.length) break;
      pos += 1; // extension label
      while (pos < bytes.length) {
        const subLen = bytes[pos++]!;
        if (subLen === 0) break;
        pos += subLen;
      }
    } else {
      break;
    }
  }
  return Math.max(1, frames);
}

/** Verifies magic bytes, parses pixel dimensions, and enforces byte, pixel, and GIF frame safety caps. */
export function detectRasterImage(bytes: Uint8Array): VerifiedRasterImage | undefined {
  if (bytes.length < 10 || bytes.length > MAX_TOOL_IMAGE_BYTES) return undefined;
  let mime: ImageMime | undefined;
  let width = 0;
  let height = 0;
  if (matchesAt(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) && asciiAt(bytes, 12, "IHDR") && bytes.length >= 24) {
    mime = "image/png";
    width = u32be(bytes, 16);
    height = u32be(bytes, 20);
  } else if (matchesAt(bytes, 0, [0xff, 0xd8, 0xff])) {
    const dim = jpegDimensions(bytes);
    if (!dim) return undefined;
    mime = "image/jpeg";
    width = dim.width;
    height = dim.height;
  } else if (asciiAt(bytes, 0, "GIF87a") || asciiAt(bytes, 0, "GIF89a")) {
    mime = "image/gif";
    width = u16le(bytes, 6);
    height = u16le(bytes, 8);
  } else if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP")) {
    const dim = webpDimensions(bytes);
    if (!dim) return undefined;
    mime = "image/webp";
    width = dim.width;
    height = dim.height;
  }
  if (!mime || width <= 0 || height <= 0) return undefined;
  if (width > MAX_TOOL_IMAGE_DIMENSION || height > MAX_TOOL_IMAGE_DIMENSION) return undefined;
  if (width * height > MAX_TOOL_IMAGE_PIXELS) return undefined;
  if (mime === "image/gif") {
    const frames = countGifFrames(bytes, MAX_TOOL_GIF_FRAMES + 1);
    if (frames > MAX_TOOL_GIF_FRAMES || width * height * frames > MAX_TOOL_GIF_TOTAL_PIXELS) {
      return undefined;
    }
  }
  return { mime, width, height };
}

function decodeBase64(raw: string): Uint8Array | undefined {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned || cleaned.length > Math.ceil((MAX_TOOL_IMAGE_BYTES * 4) / 3) + 8) return undefined;
  if (!/^[A-Za-z0-9+/=_-]+$/.test(cleaned)) return undefined;
  const standard = cleaned.replaceAll("-", "+").replaceAll("_", "/");
  try {
    const buf = Buffer.from(standard, "base64");
    return buf.length > 0 && buf.length <= MAX_TOOL_IMAGE_BYTES ? new Uint8Array(buf) : undefined;
  } catch {
    return undefined;
  }
}

export const ANY_DATA_IMAGE_URI = /data:image\/[^;\s"'<>(),]+(?:;[^;,\s"'<>()]+)*;base64,([A-Za-z0-9+/=_-]+)/gi;

export function stripDataImageUris(text: string): string {
  if (!/data:image\//i.test(text)) return text;
  ANY_DATA_IMAGE_URI.lastIndex = 0;
  return text.replace(ANY_DATA_IMAGE_URI, "[image]");
}

const EXT_MIME: Record<string, ImageMime> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export function safeImageName(hint: string | undefined, mime: ImageMime, index: number): string {
  const ext = MIME_EXT[mime];
  if (hint) {
    const leaf = basename(hint).replace(/[\u0000-\u001f\u007f/\\]+/g, "").trim();
    if (leaf && leaf !== "." && leaf !== "..") {
      const match = /^(.*)\.([A-Za-z0-9]{1,10})$/.exec(leaf);
      if (match) {
        const stem = match[1]!;
        const currentExt = match[2]!.toLowerCase();
        if (EXT_MIME[currentExt] === mime) return leaf;
        return `${stem || `image-${index + 1}`}.${ext}`;
      }
      return `${leaf}.${ext}`;
    }
  }
  return `image-${index + 1}.${ext}`;
}

/**
 * Extracts validated raster images from Claude / Codex / MCP tool-result or message payloads,
 * returning both the extracted images and a sanitized copy with raw base64 replaced by `[image]`.
 */
export function extractToolImages(
  value: unknown,
  nameHint?: string,
): { images: ExtractedImage[]; sanitized: unknown } {
  const images: ExtractedImage[] = [];
  const seen = new Set<string>();

  const collectBytes = (bytes: Uint8Array | undefined, hint?: string): boolean => {
    if (!bytes || images.length >= MAX_TOOL_IMAGES_PER_RESULT) return false;
    const verified = detectRasterImage(bytes);
    if (!verified) return false;
    const key = Buffer.from(sha256(bytes)).toString("hex");
    if (seen.has(key)) return true;
    seen.add(key);
    images.push({
      bytes,
      name: safeImageName(hint ?? nameHint, verified.mime, images.length),
      mime: verified.mime,
      width: verified.width,
      height: verified.height,
    });
    return true;
  };

  const collectDataUrl = (text: string, hint?: string): string => {
    if (!/data:image\//i.test(text)) return text;
    ANY_DATA_IMAGE_URI.lastIndex = 0;
    return text.replace(ANY_DATA_IMAGE_URI, (_full, payload: string) => {
      collectBytes(decodeBase64(payload), hint);
      return "[image]";
    });
  };

  const walk = (node: unknown, depth: number): unknown => {
    if (depth > 8 || node === null || node === undefined) return node;
    if (typeof node === "string") return collectDataUrl(node);
    if (Array.isArray(node)) return node.map((entry) => walk(entry, depth + 1));
    if (typeof node !== "object") return node;
    const obj = node as Record<string, unknown>;
    const type = typeof obj.type === "string" ? obj.type : "";
    const hint = typeof obj.name === "string" ? obj.name
      : typeof obj.filename === "string" ? obj.filename
      : typeof obj.path === "string" ? basename(obj.path)
      : undefined;

    // Anthropic content block: { type: "image", source: { type: "base64", media_type, data } }
    if (type === "image" && obj.source && typeof obj.source === "object" && !Array.isArray(obj.source)) {
      const source = obj.source as Record<string, unknown>;
      if (source.type === "base64" && typeof source.data === "string") {
        collectBytes(decodeBase64(source.data), hint);
        return { type: "text", text: "[image]" };
      }
    }

    // MCP / generic image block: { type: "image" | "output_image" | "inputImage" | "input_image", data | imageUrl | url | b64_json }
    if (type === "image" || type === "output_image" || type === "inputImage" || type === "input_image") {
      if (typeof obj.data === "string") {
        const raw = /^data:image\//i.test(obj.data) ? obj.data.slice(obj.data.indexOf(",") + 1) : obj.data;
        collectBytes(decodeBase64(raw), hint);
        return { type: "text", text: "[image]" };
      }
      if (typeof obj.b64_json === "string") {
        collectBytes(decodeBase64(obj.b64_json), hint);
        return { type: "text", text: "[image]" };
      }
      const url = typeof obj.imageUrl === "string" ? obj.imageUrl
        : typeof obj.image_url === "string" ? obj.image_url
        : typeof obj.url === "string" ? obj.url
        : undefined;
      if (url && /^data:image\//i.test(url)) {
        collectDataUrl(url, hint);
        return { type: "text", text: "[image]" };
      }
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if ((k === "b64_json" || k === "imageBase64" || k === "image_base64") && typeof v === "string") {
        collectBytes(decodeBase64(v), hint);
        out[k] = "[image]";
      } else {
        out[k] = walk(v, depth + 1);
      }
    }
    return out;
  };

  const sanitized = walk(value, 0);
  return { images, sanitized };
}

function readBoundedFd(fd: number, maxBytes: number): Uint8Array | undefined {
  const declared = regularFileSize(fd);
  if (declared <= 0 || declared > maxBytes) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  const chunkSize = Math.min(64 * 1024, Math.max(declared + 1, 4096));
  while (total <= maxBytes) {
    const remaining = maxBytes + 1 - total;
    const buf = new Uint8Array(Math.min(chunkSize, remaining));
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) return undefined;
    chunks.push(n === buf.length ? buf : buf.subarray(0, n));
  }
  if (total <= 0) return undefined;
  if (chunks.length === 1) return chunks[0]!.slice();
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * Safely reads a raster image inside the thread's project root (enforcing §5.6 path confinement
 * and denylist, descending with O_NOFOLLOW held descriptors to prevent symlink TOCTOU,
 * bounding reads to MAX_TOOL_IMAGE_BYTES, and never exposing absolute paths).
 */
export async function readConfinedProjectImage(
  cwd: string, rawPath: string, identity?: DirectoryIdentity,
): Promise<ExtractedImage | undefined> {
  if (!cwd || !rawPath || typeof rawPath !== "string") return undefined;
  let rootReal: string;
  try {
    rootReal = realpathSync(cwd);
  } catch {
    return undefined;
  }
  const full = isAbsolute(rawPath) ? rawPath : `${cwd}${sep}${rawPath}`;
  const classified = classifyApprovalPath(cwd, full);
  if (classified.outsideProject || !classified.resolved || !classified.canonical) return undefined;
  const parts = classified.canonical.split("/").filter(Boolean);
  if (
    parts.length === 0 ||
    parts.some(deniedProjectComponent) ||
    classified.lexical?.split("/").some(deniedProjectComponent)
  ) {
    return undefined;
  }
  let rootFd: number | undefined;
  let fileFd: number | undefined;
  try {
    rootFd = openProjectRoot(rootReal, identity);
    fileFd = openBelow(rootFd, parts, false);
    const bytes = readBoundedFd(fileFd, MAX_TOOL_IMAGE_BYTES);
    if (!bytes) return undefined;
    const verified = detectRasterImage(bytes);
    if (!verified) return undefined;
    return {
      bytes,
      name: safeImageName(parts[parts.length - 1], verified.mime, 0),
      mime: verified.mime,
      width: verified.width,
      height: verified.height,
    };
  } catch {
    return undefined;
  } finally {
    if (fileFd !== undefined) closeSync(fileFd);
    if (rootFd !== undefined) closeSync(rootFd);
  }
}

/**
 * Encrypts & uploads extracted images through the daemon's active attachment backend (user S3 or relay/local)
 * as fixed-version thread attachments. Individual upload failures never fail the run.
 */
export async function sealToolImages(
  images: readonly ExtractedImage[],
  uploadAttachment: ((bytes: Uint8Array) => Promise<BlobReference>) | undefined,
  newId: (prefix: string) => string,
): Promise<AttachmentMeta[]> {
  if (!uploadAttachment || images.length === 0) return [];
  const sealed: AttachmentMeta[] = [];
  for (const img of images) {
    try {
      const ref = await uploadAttachment(img.bytes);
      sealed.push({
        id: newId("att"),
        name: img.name,
        mime: img.mime,
        size: img.bytes.length,
        blob: ref.blob,
        fileKey: ref.fileKey,
        ...(ref.storageId !== undefined && { storageId: ref.storageId }),
        width: img.width,
        height: img.height,
      });
    } catch {
      // Storage may be unconfigured or offline; keep sanitized text and skip attachment.
    }
  }
  return sealed;
}
