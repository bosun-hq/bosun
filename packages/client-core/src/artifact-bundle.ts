import { ProtocolError } from "@bosun/protocol";
import type { ArtifactSite } from "./types.ts";

export const MAX_WEB_SINGLE_ARTIFACT_BYTES = 16 * 1024 * 1024; // 16 MiB (matches protocol MAX_ARTIFACT_FILE_BYTES)
export const MAX_WEB_SITE_ARCHIVE_BYTES = 32 * 1024 * 1024; // 32 MiB bounded web archive download cap
export const MAX_WEB_SITE_CONTENT_BYTES = 32 * 1024 * 1024; // 32 MiB total unpacked cap
export const MAX_WEB_SITE_ENTRY_BYTES = 16 * 1024 * 1024; // 16 MiB per-file cap
export const MAX_WEB_SITE_FILES = 2_000;
export const MAX_ZIP_EXPANSION_RATIO = 100;
export const MAX_COMPILED_BUNDLE_HTML_BYTES = 24 * 1024 * 1024;
const MAX_PAX_BYTES = 16 * 1024;
const MAX_CSS_IMPORT_DEPTH = 4;
const ZIP_BOMB_RATIO_FLOOR_BYTES = 64 * 1024;

export interface BundleUnpackLimits {
  maxArchiveBytes?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  maxFiles?: number;
  maxExpansionRatio?: number;
}

export interface CompiledStaticSite {
  html: string;
  entry: string;
  format: "tar" | "zip";
  fileCount: number;
  inlinedAssets: number;
  scripts: number;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const utf8StrictDecoder = new TextDecoder("utf-8", { fatal: true });

const SAFE_INLINE_ASSET_MIME: Record<string, string> = {
  css: "text/css",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
};

function extOf(path: string): string {
  const slash = path.lastIndexOf("/");
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

/**
 * Strictly validates a relative archive member path, rejecting empty strings, absolute paths,
 * Windows drive prefixes, backslashes, NUL/control bytes, `.` and `..` traversal segments,
 * and excessive lengths. Returns the canonical forward-slash relative path without leading `./`.
 */
export function normalizeSafeBundlePath(raw: string): string | null {
  if (!raw || raw.length > 1024) return null;
  if (raw.includes("\0") || raw.includes("\\")) return null;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  let trimmed = raw;
  // Strip benign leading `./` prefixes produced by `tar -cf out.tar .`.
  while (trimmed.startsWith("./")) {
    trimmed = trimmed.slice(2);
  }
  // Strip single trailing `/` only for callers explicitly checking directory markers; file callers pass non-dir.
  if (trimmed.endsWith("/")) {
    trimmed = trimmed.slice(0, -1);
  }
  if (!trimmed || trimmed.startsWith("/")) return null;
  if (/^[A-Za-z]:/.test(trimmed)) return null;

  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
  }
  return segments.join("/");
}

/**
 * Resolves a relative resource reference (`href`/`src`/`url(...)`) from `baseFilePath` strictly
 * within the bundle root. Returns `null` for external origins, protocol-relative URLs, data/blob/js
 * schemes, or any `..` traversal escaping above bundle root.
 */
export function resolveBundleRelativePath(baseFilePath: string, rawRef: string): string | null {
  const cleaned = rawRef.trim();
  if (!cleaned || cleaned.startsWith("#")) return null;
  // Reject protocol-relative (`//host`), absolute external schemes (`http:`, `javascript:`, etc.), and backslashes.
  if (cleaned.startsWith("//") || cleaned.includes("\\") || cleaned.includes("\0")) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(cleaned)) return null;

  const withoutHash = cleaned.split("#", 1)[0] ?? "";
  const withoutQuery = withoutHash.split("?", 1)[0] ?? "";
  if (!withoutQuery) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    return null;
  }
  if (decoded.includes("\\") || decoded.includes("\0")) return null;

  const baseSegments = baseFilePath.includes("/") ? baseFilePath.split("/").slice(0, -1) : [];
  const stack: string[] = decoded.startsWith("/") ? [] : [...baseSegments];
  const parts = (decoded.startsWith("/") ? decoded.slice(1) : decoded).split("/");
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return null; // Traversal escape above bundle root!
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  if (stack.length === 0) return null;
  return normalizeSafeBundlePath(stack.join("/"));
}

// ---------------------------------------------------------------------------
// Safe POSIX ustar / PAX TAR Unpacker (mirrors `bosun-client-core/src/artifact_host/tar.rs`)
// ---------------------------------------------------------------------------

function readAsciiString(buf: Uint8Array, start: number, len: number): string {
  let end = start;
  const limit = start + len;
  while (end < limit && buf[end] !== 0) end++;
  return utf8Decoder.decode(buf.subarray(start, end));
}

function parseTarOctal(buf: Uint8Array, start: number, len: number): number | null {
  const raw = readAsciiString(buf, start, len).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) return null;
  const val = Number.parseInt(raw, 8);
  return Number.isSafeInteger(val) && val >= 0 ? val : null;
}

function verifyTarChecksum(header: Uint8Array): boolean {
  const stored = parseTarOctal(header, 148, 8);
  if (stored === null) return false;
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : header[i]!;
    unsignedSum += b;
    signedSum += b >= 128 ? b - 256 : b;
  }
  return stored === unsignedSum || stored === signedSum;
}

function isZeroBlock(block: Uint8Array): boolean {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function parsePaxRecords(data: Uint8Array): { path?: string; size?: number } {
  if (data.byteLength > MAX_PAX_BYTES) {
    throw new ProtocolError("invalid", "TAR PAX 扩展头超出安全上限");
  }
  const text = utf8StrictDecoder.decode(data);
  let pos = 0;
  let paxPath: string | undefined;
  let paxSize: number | undefined;
  while (pos < text.length) {
    const sp = text.indexOf(" ", pos);
    if (sp <= pos) throw new ProtocolError("invalid", "TAR PAX 记录格式无效");
    const lenStr = text.slice(pos, sp);
    if (!/^\d+$/.test(lenStr)) throw new ProtocolError("invalid", "TAR PAX 记录长度无效");
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isSafeInteger(recLen) || recLen <= sp - pos + 1 || pos + recLen > text.length) {
      throw new ProtocolError("invalid", "TAR PAX 记录越界");
    }
    const body = text.slice(sp + 1, pos + recLen);
    if (!body.endsWith("\n")) throw new ProtocolError("invalid", "TAR PAX 记录缺少换行结束符");
    const eq = body.indexOf("=");
    if (eq > 0) {
      const key = body.slice(0, eq);
      const val = body.slice(eq + 1, -1);
      if (key === "path") paxPath = val;
      else if (key === "size") {
        if (!/^\d+$/.test(val)) throw new ProtocolError("invalid", "TAR PAX size 字段无效");
        const parsed = Number.parseInt(val, 10);
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          throw new ProtocolError("invalid", "TAR PAX size 超出范围");
        }
        paxSize = parsed;
      }
    }
    pos += recLen;
  }
  return { ...(paxPath !== undefined ? { path: paxPath } : {}), ...(paxSize !== undefined ? { size: paxSize } : {}) };
}

export function unpackSafeTarArchive(
  bytes: Uint8Array,
  limits: BundleUnpackLimits = {},
): Map<string, Uint8Array> {
  const maxArchiveBytes = limits.maxArchiveBytes ?? MAX_WEB_SITE_ARCHIVE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_WEB_SITE_CONTENT_BYTES;
  const maxEntryBytes = limits.maxEntryBytes ?? MAX_WEB_SITE_ENTRY_BYTES;
  const maxFiles = limits.maxFiles ?? MAX_WEB_SITE_FILES;

  if (bytes.byteLength === 0 || bytes.byteLength > maxArchiveBytes) {
    throw new ProtocolError("too_large", "多文件站点压缩包大小超出安全预览限制");
  }
  if (bytes.byteLength % 512 !== 0) {
    throw new ProtocolError("invalid", "TAR 归档未按 512 字节对齐");
  }

  const files = new Map<string, Uint8Array>();
  let totalBytes = 0;
  let offset = 0;
  let pendingPax: { path?: string; size?: number } | null = null;

  while (offset < bytes.byteLength) {
    const header = bytes.subarray(offset, offset + 512);
    offset += 512;

    if (isZeroBlock(header)) {
      // Every remaining trailing block MUST be all zeroes (reject appended/smuggled data).
      while (offset < bytes.byteLength) {
        if (!isZeroBlock(bytes.subarray(offset, offset + 512))) {
          throw new ProtocolError("invalid", "TAR 归档尾部包含非法非零数据");
        }
        offset += 512;
      }
      break;
    }

    if (!verifyTarChecksum(header)) {
      throw new ProtocolError("invalid", "TAR 文件头校验和验证失败");
    }

    const typeflag = header[156]!;
    const rawSize = parseTarOctal(header, 124, 12);
    if (rawSize === null) {
      throw new ProtocolError("invalid", "TAR 成员长度字段无效");
    }
    const size = pendingPax?.size ?? rawSize;
    if (size > maxEntryBytes) {
      throw new ProtocolError("too_large", "TAR 单文件体积超出安全限制");
    }
    const padded = Math.ceil(size / 512) * 512;
    if (offset + padded > bytes.byteLength) {
      throw new ProtocolError("invalid", "TAR 成员内容截断");
    }
    const data = bytes.subarray(offset, offset + size);
    offset += padded;

    // PAX extended header ('x') applies only to the immediately following entry.
    if (typeflag === 0x78 /* 'x' */) {
      pendingPax = parsePaxRecords(data);
      continue;
    }
    // Global PAX header ('g'): validate bounded size and ignore metadata cleanly.
    if (typeflag === 0x67 /* 'g' */) {
      if (size > MAX_PAX_BYTES) {
        throw new ProtocolError("invalid", "TAR 全局 PAX 头超出安全上限");
      }
      pendingPax = null;
      continue;
    }

    const rawName = readAsciiString(header, 0, 100);
    const rawPrefix = readAsciiString(header, 345, 155);
    const combinedRaw = pendingPax?.path ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    pendingPax = null;

    // Allow ONLY regular files ('0' or '\0') and directories ('5').
    // Strictly reject symlinks ('2'), hardlinks ('1'), devices ('3','4','6'), and unknown types.
    if (typeflag === 0x35 /* '5' */) {
      // Directory entries are allowed as long as they do not contain traversal segments.
      if (combinedRaw !== "." && combinedRaw !== "./") {
        if (!normalizeSafeBundlePath(combinedRaw)) {
          throw new ProtocolError("invalid", "压缩包包含非法目录路径（已拦截路径穿越）");
        }
      }
      continue;
    }

    if (typeflag !== 0x30 /* '0' */ && typeflag !== 0x00) {
      throw new ProtocolError("invalid", "压缩包包含不受支持的链接或特殊文件类型，已拒绝预览");
    }

    const safePath = normalizeSafeBundlePath(combinedRaw);
    if (!safePath) {
      throw new ProtocolError("invalid", "压缩包包含非法文件路径（已拦截路径穿越）");
    }
    if (files.has(safePath)) {
      throw new ProtocolError("invalid", `压缩包包含重复文件路径：${safePath}`);
    }
    if (files.size >= maxFiles) {
      throw new ProtocolError("too_large", "多文件站点文件数量超出安全上限");
    }
    totalBytes += size;
    if (totalBytes > maxTotalBytes) {
      throw new ProtocolError("too_large", "多文件站点解包总大小超出安全上限");
    }
    files.set(safePath, data.slice());
  }

  return files;
}

// ---------------------------------------------------------------------------
// Safe Static ZIP Unpacker with Streaming Anti-Zip-Bomb & CRC-32 Enforcement
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

async function inflateRawBounded(
  compressed: Uint8Array,
  maxBytes: number,
  expectedBytes: number,
): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new ProtocolError("unsupported", "当前浏览器环境不支持 ZIP 解压流");
  }
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  // Write compressed input asynchronously while draining output with strict byte-budget enforcement.
  const writePromise = (async () => {
    try {
      await writer.write(compressed as BufferSource);
      await writer.close();
    } catch {
      // Reader may cancel early on zip-bomb detection.
    }
  })();

  const chunks: Uint8Array[] = [];
  let total = 0;
  const hardLimit = Math.min(maxBytes, expectedBytes);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > hardLimit) {
        await reader.cancel().catch(() => {});
        throw new ProtocolError("too_large", "ZIP 压缩包解压体积超限（已拦截压缩炸弹）");
      }
      chunks.push(value);
    }
  } finally {
    await writePromise.catch(() => {});
  }

  if (total !== expectedBytes) {
    throw new ProtocolError("invalid", "ZIP 成员解压长度与声明不一致");
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const ch of chunks) {
    out.set(ch, pos);
    pos += ch.byteLength;
  }
  return out;
}

export async function unpackSafeZipArchive(
  bytes: Uint8Array,
  limits: BundleUnpackLimits = {},
): Promise<Map<string, Uint8Array>> {
  const maxArchiveBytes = limits.maxArchiveBytes ?? MAX_WEB_SITE_ARCHIVE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_WEB_SITE_CONTENT_BYTES;
  const maxEntryBytes = limits.maxEntryBytes ?? MAX_WEB_SITE_ENTRY_BYTES;
  const maxFiles = limits.maxFiles ?? MAX_WEB_SITE_FILES;
  const maxRatio = limits.maxExpansionRatio ?? MAX_ZIP_EXPANSION_RATIO;

  if (bytes.byteLength < 22 || bytes.byteLength > maxArchiveBytes) {
    throw new ProtocolError("too_large", "ZIP 站点压缩包大小无效或超出限制");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate End of Central Directory record (0x06054b50) within last 65,557 bytes.
  const searchStart = Math.max(0, bytes.byteLength - 65_557);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= searchStart; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.byteLength) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new ProtocolError("invalid", "ZIP 归档缺少有效的中央目录结束标记");
  }

  const diskNum = view.getUint16(eocdOffset + 4, true);
  const cdDisk = view.getUint16(eocdOffset + 6, true);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNum !== 0 || cdDisk !== 0 || entryCount === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new ProtocolError("unsupported", "暂不支持分卷或 ZIP64 扩展归档");
  }
  if (entryCount > maxFiles * 2) {
    throw new ProtocolError("too_large", "ZIP 归档成员数量超出安全上限");
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new ProtocolError("invalid", "ZIP 中央目录边界无效");
  }

  const files = new Map<string, Uint8Array>();
  let totalBytes = 0;
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdEnd || view.getUint32(pos, true) !== 0x02014b50) {
      throw new ProtocolError("invalid", "ZIP 中央目录项损坏");
    }
    const versionMadeBy = view.getUint16(pos + 4, true);
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const expectedCrc = view.getUint32(pos + 16, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const extAttrs = view.getUint32(pos + 38, true);
    const localOffset = view.getUint32(pos + 42, true);

    if (pos + 46 + nameLen + extraLen + commentLen > cdEnd) {
      throw new ProtocolError("invalid", "ZIP 中央目录项越界");
    }
    const rawName = utf8Decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    if ((flags & 0x01) !== 0) {
      throw new ProtocolError("unsupported", "不支持加密 ZIP 站点压缩包");
    }
    // Reject Unix symlinks (mode 0o120000 in upper 16 bits of external attributes when made on Unix).
    if ((versionMadeBy >> 8) === 3 && ((extAttrs >>> 16) & 0o170000) === 0o120000) {
      throw new ProtocolError("invalid", "ZIP 归档包含符号链接，已拒绝预览");
    }

    if (rawName.endsWith("/")) {
      if (rawName !== "./" && !normalizeSafeBundlePath(rawName)) {
        throw new ProtocolError("invalid", "ZIP 归档包含非法目录路径（已拦截路径穿越）");
      }
      continue;
    }

    const safePath = normalizeSafeBundlePath(rawName);
    if (!safePath) {
      throw new ProtocolError("invalid", "ZIP 归档包含非法文件路径（已拦截路径穿越）");
    }
    if (files.has(safePath)) {
      throw new ProtocolError("invalid", `ZIP 归档包含重复文件路径：${safePath}`);
    }
    if (files.size >= maxFiles) {
      throw new ProtocolError("too_large", "多文件站点文件数量超出安全上限");
    }
    if (uncompSize > maxEntryBytes) {
      throw new ProtocolError("too_large", "ZIP 单文件体积超出安全限制");
    }
    if (totalBytes + uncompSize > maxTotalBytes) {
      throw new ProtocolError("too_large", "ZIP 解包总大小超出安全上限");
    }
    if (uncompSize > ZIP_BOMB_RATIO_FLOOR_BYTES) {
      if (compSize === 0 || uncompSize / compSize > maxRatio) {
        throw new ProtocolError("too_large", "ZIP 压缩比异常（已拦截压缩炸弹）");
      }
    }

    if (localOffset + 30 > cdOffset || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new ProtocolError("invalid", "ZIP 本地文件头损坏");
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > cdOffset) {
      throw new ProtocolError("invalid", "ZIP 成员数据越界");
    }
    const compSlice = bytes.subarray(dataStart, dataStart + compSize);

    let unpacked: Uint8Array;
    if (method === 0) {
      if (compSize !== uncompSize) {
        throw new ProtocolError("invalid", "ZIP 存储型成员大小不一致");
      }
      unpacked = compSlice.slice();
    } else if (method === 8) {
      const ratioBudget = Math.max(ZIP_BOMB_RATIO_FLOOR_BYTES, compSize * maxRatio);
      const entryBudget = Math.min(maxEntryBytes, maxTotalBytes - totalBytes, ratioBudget);
      unpacked = await inflateRawBounded(compSlice, entryBudget, uncompSize);
    } else {
      throw new ProtocolError("unsupported", `不支持的 ZIP 压缩算法 (${method})`);
    }

    if (crc32(unpacked) !== expectedCrc) {
      throw new ProtocolError("integrity", `ZIP 成员 ${safePath} CRC-32 校验失败`);
    }
    totalBytes += unpacked.byteLength;
    files.set(safePath, unpacked);
  }

  return files;
}

// ---------------------------------------------------------------------------
// Multi-File HTML Bundle Compiler (Zero Network)
// ---------------------------------------------------------------------------

function bytesToBase64(bytes: Uint8Array): string {
  const g = globalThis as { Buffer?: { from(input: Uint8Array): { toString(enc: string): string } } };
  if (g.Buffer) {
    return g.Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function assetDataUri(
  files: ReadonlyMap<string, Uint8Array>,
  baseFilePath: string,
  rawRef: string,
  budget: { used: number; limit: number; count: number },
): string | null {
  const resolved = resolveBundleRelativePath(baseFilePath, rawRef);
  if (!resolved) return null;
  const content = files.get(resolved);
  if (!content) return null;
  const mime = SAFE_INLINE_ASSET_MIME[extOf(resolved)];
  if (!mime || mime === "text/css") return null;
  const encodedLen = Math.ceil(content.byteLength / 3) * 4 + mime.length + 14;
  if (budget.used + encodedLen > budget.limit) {
    throw new ProtocolError("too_large", "多文件站点内联资源总大小超出安全上限");
  }
  budget.used += encodedLen;
  budget.count += 1;
  return `data:${mime};base64,${bytesToBase64(content)}`;
}

function inlineCssText(
  css: string,
  cssPath: string,
  files: ReadonlyMap<string, Uint8Array>,
  budget: { used: number; limit: number; count: number },
  depth: number,
  ancestors: ReadonlySet<string>,
): string {
  // 1. Resolve relative `@import "..."` or `@import url("...")` rules strictly within the bundle.
  let out = css.replace(
    /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)|"([^"]+)"|'([^']+)')([^;]*);/gi,
    (_match, u1: string | undefined, u2: string | undefined, u3: string | undefined, s1: string | undefined, s2: string | undefined, media: string | undefined) => {
      const ref = (u1 ?? u2 ?? u3 ?? s1 ?? s2 ?? "").trim();
      if (depth >= MAX_CSS_IMPORT_DEPTH) return "";
      const resolved = resolveBundleRelativePath(cssPath, ref);
      if (!resolved || ancestors.has(resolved) || extOf(resolved) !== "css") return "";
      const importedBytes = files.get(resolved);
      if (!importedBytes) return "";
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(resolved);
      const importedCss = inlineCssText(
        utf8Decoder.decode(importedBytes),
        resolved,
        files,
        budget,
        depth + 1,
        nextAncestors,
      );
      if (budget.used + importedCss.length > budget.limit) {
        throw new ProtocolError("too_large", "多文件站点样式表展开体积超出安全上限");
      }
      budget.used += importedCss.length;
      budget.count += 1;
      const mediaTrimmed = media?.trim();
      return mediaTrimmed ? `@media ${mediaTrimmed} { ${importedCss} }` : importedCss;
    },
  );

  // 2. Rewrite `url(...)` references: inline safe static relative assets, block external/unsafe URLs.
  out = out.replace(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi,
    (_match, d1: string | undefined, d2: string | undefined, d3: string | undefined) => {
      const ref = (d1 ?? d2 ?? d3 ?? "").trim();
      if (!ref) return "url(about:invalid)";
      if (ref.startsWith("#")) return `url("${ref}")`;
      if (/^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml|x-icon|bmp);/i.test(ref) || /^data:font\//i.test(ref)) {
        return `url("${ref}")`;
      }
      const inlined = assetDataUri(files, cssPath, ref, budget);
      return inlined ? `url("${inlined}")` : "url(about:invalid)";
    },
  );

  return out;
}

function rewriteSrcset(
  srcset: string,
  baseFilePath: string,
  files: ReadonlyMap<string, Uint8Array>,
  budget: { used: number; limit: number; count: number },
): string {
  return srcset
    .split(",")
    .map(part => {
      const trimmed = part.trim();
      if (!trimmed) return "";
      const firstSpace = trimmed.search(/\s/);
      const urlPart = firstSpace >= 0 ? trimmed.slice(0, firstSpace) : trimmed;
      const descriptor = firstSpace >= 0 ? trimmed.slice(firstSpace) : "";
      const inlined = assetDataUri(files, baseFilePath, urlPart, budget);
      return inlined ? `${inlined}${descriptor}` : "";
    })
    .filter(Boolean)
    .join(", ");
}

function getAttr(tag: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : null;
}

function replaceAttrUrl(
  tag: string,
  attrName: string,
  baseFilePath: string,
  files: ReadonlyMap<string, Uint8Array>,
  budget: { used: number; limit: number; count: number },
): string {
  const re = new RegExp(
    `(\\b${attrName}\\s*=\\s*)(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`,
    "i",
  );
  return tag.replace(re, (full, prefix: string, q1: string | undefined, q2: string | undefined, q3: string | undefined) => {
    const ref = (q1 ?? q2 ?? q3 ?? "").trim();
    if (!ref || ref.startsWith("#")) return full;
    if (/^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml|x-icon|bmp);/i.test(ref)) {
      return full;
    }
    const inlined = assetDataUri(files, baseFilePath, ref, budget);
    return inlined ? `${prefix}"${inlined}"` : `${prefix}""`;
  });
}

const JS_FILE = /^(?:js|mjs|cjs)$/;
/** Where a module names another file of the site. */
const MODULE_IMPORT = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(["'])(\.{0,2}\/[^"'\n]+)\2/g;

/**
 * Gives the page its scripts without a network. A module has no address in the frame that others could be relative to, so
 * the modules find each other by name in an import map.
 */
class SiteScripts {
  private readonly modules = new Map<string, string>();
  private readonly tags: string[] = [];

  constructor(
    private readonly files: ReadonlyMap<string, Uint8Array>,
    private readonly entry: string,
    private readonly budget: { used: number; limit: number; count: number },
  ) {}

  /** Takes the scripts out, so that nothing else changes the text inside them. */
  take(html: string): string {
    return html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (_all, attrs: string, body: string) => {
      this.tags.push(this.tag(attrs, body));
      return `<!--bosun-script:${this.tags.length - 1}-->`;
    });
  }

  putBack(html: string): string {
    const page = html.replace(/<!--bosun-script:(\d+)-->/g, (all, index: string) => this.tags[Number(index)] ?? all);
    if (this.modules.size === 0) return page;
    const map = JSON.stringify({ imports: Object.fromEntries(this.modules) }).replace(/</g, "\\u003c");
    // It has to come before the first module, and the doctype has to stay first.
    const at = /^\s*(?:<!doctype[^>]*>)?\s*(?:<html\b[^>]*>)?\s*(?:<head\b[^>]*>)?/i.exec(page)![0].length;
    return `${page.slice(0, at)}<script type="importmap">${map}</script>${page.slice(at)}`;
  }

  get count(): number {
    return this.tags.length;
  }

  private tag(attrs: string, body: string): string {
    const open = `<script${attrs}>`;
    const isModule = getAttr(open, "type")?.toLowerCase() === "module";
    const src = getAttr(open, "src");
    // An address outside the site stays. The frame's policy stops it, and the page can say so.
    if (src === null) return `${open}${isModule ? this.named(body, this.entry) : body}</script>`;
    const path = resolveBundleRelativePath(this.entry, src);
    if (!path || !this.files.has(path) || !JS_FILE.test(extOf(path))) return `${open}</script>`;
    const code = this.read(path);
    const address = this.address(isModule ? this.named(code, path) : code);
    return `${open.replace(/(\bsrc\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/i, `$1"${address}"`)}</script>`;
  }

  private named(code: string, path: string): string {
    return code.replace(MODULE_IMPORT, (all, before: string, quote: string, ref: string) => {
      const target = resolveBundleRelativePath(path, ref);
      if (!target || !this.files.has(target) || !JS_FILE.test(extOf(target))) return all;
      const name = `bosun-site/${target}`;
      if (!this.modules.has(name)) {
        // Modules can import each other in a circle.
        this.modules.set(name, "");
        this.modules.set(name, this.address(this.named(this.read(target), target)));
      }
      return `${before}${quote}${name}${quote}`;
    });
  }

  private read(path: string): string {
    return utf8Decoder.decode(this.files.get(path)!);
  }

  private address(code: string): string {
    const address = `data:text/javascript;base64,${bytesToBase64(new TextEncoder().encode(code))}`;
    if (this.budget.used + address.length > this.budget.limit) {
      throw new ProtocolError("too_large", "多文件站点内联脚本后超出安全体积上限");
    }
    this.budget.used += address.length;
    this.budget.count += 1;
    return address;
  }
}

function detectStaticBundleFormat(bytes: Uint8Array): "zip" | "tar" | null {
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
  ) {
    return "zip";
  }
  if (bytes.byteLength >= 512 && bytes.byteLength % 512 === 0) {
    return "tar";
  }
  return null;
}

const MAX_REMEMBERED_SITE_BYTES = 128 * 1024 * 1024;

/** Keeps the archives of the sites that were opened last. */
export function rememberSite(sites: Map<string, ArtifactSite>, key: string, site: ArtifactSite): void {
  sites.delete(key);
  sites.set(key, site);
  let bytes = 0;
  for (const { archive } of sites.values()) bytes += archive.byteLength;
  for (const [oldest, { archive }] of sites) {
    if (bytes <= MAX_REMEMBERED_SITE_BYTES || oldest === key) break;
    sites.delete(oldest);
    bytes -= archive.byteLength;
  }
}

/**
 * Another page of a site, put together like its first one. `address` is what a link on the page `from` says.
 * `undefined` when the site has no such page.
 */
export async function openSitePage(archive: Uint8Array, from: string, address: string): Promise<{ path: string; html: string } | undefined> {
  const [target = ""] = address.split(/[?#]/, 1);
  // `./` and `docs/` mean the page that a web server opens there.
  const folder = /(?:^|\/)\.{0,2}$/.test(target);
  const path = target === "" ? from : resolveBundleRelativePath(from, folder ? `${target.replace(/\/$/, "")}/index.html` : target);
  if (!path) return undefined;
  const candidates = extOf(path) === "" ? [`${path}.html`, `${path}/index.html`] : [path];
  for (const entry of candidates) {
    try {
      return { path: entry, html: (await compileStaticSiteBundle(archive, { entry })).html };
    } catch {
      // Not a page, or not there.
    }
  }
  return undefined;
}

/**
 * Verifies, safely unpacks (blocking path traversal, symlinks, and zip/tar bombs), and compiles
 * a multi-file static HTML site archive (TAR or ZIP) into a self-contained static HTML string
 * for a sandboxed frame without an origin and without network access. Its own scripts run there.
 */
export async function compileStaticSiteBundle(
  bytes: Uint8Array,
  options?: {
    entry?: string;
    limits?: BundleUnpackLimits;
    maxCompiledBytes?: number;
  },
): Promise<CompiledStaticSite> {
  const format = detectStaticBundleFormat(bytes);
  if (!format) {
    throw new ProtocolError("unsupported", "不支持的多文件站点打包格式，仅支持标准 TAR 或 ZIP 静态站点归档");
  }

  const files =
    format === "zip"
      ? await unpackSafeZipArchive(bytes, options?.limits)
      : unpackSafeTarArchive(bytes, options?.limits);

  const rawEntry = options?.entry?.trim() || "index.html";
  const entry = normalizeSafeBundlePath(rawEntry);
  if (!entry || (extOf(entry) !== "html" && extOf(entry) !== "htm")) {
    throw new ProtocolError("invalid", "多文件站点入口文件路径无效");
  }
  const entryBytes = files.get(entry);
  if (!entryBytes) {
    throw new ProtocolError("unsupported", `多文件站点缺少入口页面 ${entry}，暂无法在线预览`);
  }

  const maxCompiledBytes = options?.maxCompiledBytes ?? MAX_COMPILED_BUNDLE_HTML_BYTES;
  let html = utf8Decoder.decode(entryBytes);
  const budget = { used: html.length, limit: maxCompiledBytes, count: 0 };

  // 1. The page's own scripts come from the bundle. `<base>` would move every relative address.
  const scripts = new SiteScripts(files, entry, budget);
  html = scripts.take(html);
  html = html.replace(/<base\b[^>]*>/gi, "");

  // 2. Inline relative `<link rel="stylesheet">` and `<link rel="icon">` tags from verified bundle.
  html = html.replace(/<link\b[^>]*>/gi, tag => {
    const rel = (getAttr(tag, "rel") ?? "").toLowerCase();
    const href = getAttr(tag, "href");
    if (!href) return "";
    if (rel.split(/\s+/).includes("stylesheet")) {
      const resolved = resolveBundleRelativePath(entry, href);
      if (!resolved || extOf(resolved) !== "css") return "";
      const cssBytes = files.get(resolved);
      if (!cssBytes) return "";
      const inlined = inlineCssText(
        utf8Decoder.decode(cssBytes),
        resolved,
        files,
        budget,
        0,
        new Set([resolved]),
      );
      if (budget.used + inlined.length > budget.limit) {
        throw new ProtocolError("too_large", "多文件站点样式表内联后超出安全体积上限");
      }
      budget.used += inlined.length;
      budget.count += 1;
      const safeCss = inlined.replace(/<\/style/gi, "<\\/style");
      return `<style data-bosun-bundle-css="${resolved}">${safeCss}</style>`;
    }
    if (rel.split(/\s+/).includes("icon")) {
      const inlined = assetDataUri(files, entry, href, budget);
      return inlined ? `<link rel="icon" href="${inlined}">` : "";
    }
    return "";
  });

  // 3. Rewrite relative `url(...)` inside inline `<style>` blocks.
  html = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, (_m, open: string, body: string, close: string) => {
    const rewritten = inlineCssText(body, entry, files, budget, 0, new Set());
    return `${open}${rewritten.replace(/<\/style/gi, "<\\/style")}${close}`;
  });

  // 4. Rewrite relative `src` / `srcset` / `href` / `xlink:href` on static media tags (`img`, `source`, SVG `image`).
  html = html.replace(/<(?:img|source)\b[^>]*>/gi, tag => {
    let next = replaceAttrUrl(tag, "src", entry, files, budget);
    next = next.replace(
      /(\bsrcset\s*=\s*)(?:"([^"]*)"|'([^']*)')/i,
      (_m, prefix: string, q1: string | undefined, q2: string | undefined) => {
        const rewritten = rewriteSrcset(q1 ?? q2 ?? "", entry, files, budget);
        return `${prefix}"${rewritten}"`;
      },
    );
    return next;
  });

  html = html.replace(/<image\b[^>]*>/gi, tag => {
    let next = replaceAttrUrl(tag, "href", entry, files, budget);
    next = replaceAttrUrl(next, "xlink:href", entry, files, budget);
    return next;
  });

  // 5. Rewrite relative `url(...)` in inline `style="..."` attributes.
  html = html.replace(
    /(\bstyle\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi,
    (_m, prefix: string, q1: string | undefined, q2: string | undefined) => {
      const rawStyle = q1 ?? q2 ?? "";
      if (!/url\s*\(/i.test(rawStyle)) return _m;
      const rewritten = inlineCssText(rawStyle, entry, files, budget, 0, new Set());
      const escaped = rewritten.replace(/"/g, "&quot;");
      return `${prefix}"${escaped}"`;
    },
  );

  // 6. The scripts go back where they were.
  html = scripts.putBack(html);

  if (html.length > maxCompiledBytes) {
    throw new ProtocolError("too_large", "多文件站点编译后的预览内容超出安全上限");
  }

  return {
    html,
    entry,
    format,
    fileCount: files.size,
    inlinedAssets: budget.count,
    scripts: scripts.count,
  };
}
