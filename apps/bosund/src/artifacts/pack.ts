// Artifact packaging, deterministic uncompressed ustar/PAX tar builder, tar validator, media wrapper, and FD-confined path reading.
// Note: Bun does not expose directory-relative openat/O_NOFOLLOW/readSync primitives natively, so ../files/descriptor.ts and node:fs are used.
import { closeSync, readSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import { sha256 } from "@bosun/crypto";
import {
  ARTIFACT_KINDS,
  b64u,
  isArtifactEntryPath,
  MAX_ARTIFACT_FILE_BYTES,
  MAX_ARTIFACT_SITE_ARCHIVE_BYTES,
  MAX_ARTIFACT_SITE_CONTENT_BYTES,
  MAX_ARTIFACT_SITE_FILES,
  normalizeArtifactTitle,
  type ArtifactKind,
} from "@bosun/protocol";
import { entries, entryKind, FileLookupError, openBelow, openProjectRoot, regularFileSize, RootChangedError } from "../files/descriptor.ts";
import type { DirectoryIdentity } from "../terminal/cwd.ts";
import { deniedProjectComponent, validProjectComponent } from "../files/path-policy.ts";

export type ArtifactErrorCode =
  | "invalid"
  | "not_found"
  | "denied"
  | "too_large"
  | "unsupported_content"
  | "read_only"
  | "unavailable"
  | "artifact_deleted"
  | "thread_archived"
  | "conflict";

export class ArtifactError extends Error {
  constructor(readonly code: ArtifactErrorCode, message: string) {
    super(message);
    this.name = "ArtifactError";
  }
}

export interface PackedArtifact {
  artifactKind: ArtifactKind;
  entry?: string;
  files?: number;
  bytes: number;
  plaintext: Uint8Array;
  sha256: string;
  replies: boolean;
  defaultTitle: string;
  warnings: string[];
}

export interface TarMember {
  path: string;
  bytes: Uint8Array;
}

const encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const MEDIA_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".pdf"]);
const HTML_EXTENSIONS = new Set([".html", ".htm"]);
const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_SITE_WALK_DEPTH = 32;
const MAX_SITE_WALK_ENTRIES = 20_000;
const MAX_PACK_WARNINGS = 50;
const READ_CHUNK_BYTES = 64 * 1024;

function utf8Len(s: string): number {
  return encoder.encode(s).byteLength;
}

function isControlFreeRelativePath(p: string): boolean {
  if (!p || utf8Len(p) > 512 || p.startsWith("/") || p.endsWith("/") || p.includes("\\") || CONTROL_CHARS.test(p)) {
    return false;
  }
  const parts = p.split("/");
  return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizeAssetFilename(rawName: string, fallbackExt: string): string {
  const ext = fallbackExt.toLowerCase();
  const base = basename(rawName).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  const rawStem = ext && base.toLowerCase().endsWith(ext) ? base.slice(0, -ext.length) : base;
  const stem = rawStem.replace(/^\.+/, "");
  if (!stem || base.toLowerCase() === "index.html" || base.toLowerCase() === "index.htm") {
    return `asset${ext}`;
  }
  const maxStem = Math.max(1, 96 - ext.length);
  return `${stem.slice(0, maxStem)}${ext}`;
}

function isWithinRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\");
}

/** A directory artifacts may be packed from: with an identity, the directory opened there must still have it. */
export type AllowedRoot = string | { path: string; identity?: DirectoryIdentity };

function resolveContainedTarget(inputPath: string, allowedRoots: readonly AllowedRoot[]):
  { root: string; identity?: DirectoryIdentity; parts: string[]; absPath: string } {
  if (typeof inputPath !== "string" || inputPath.length === 0 || inputPath.includes("\0") || inputPath.length > 4096) {
    throw new ArtifactError("invalid", "Artifact path is invalid.");
  }
  const canonicalRoots: string[] = [];
  const identities = new Map<string, DirectoryIdentity>();
  for (const allowed of allowedRoots) {
    const root = typeof allowed === "string" ? allowed : allowed.path;
    if (!root) continue;
    try {
      const canonical = realpathSync(root);
      canonicalRoots.push(canonical);
      if (typeof allowed !== "string" && allowed.identity) identities.set(canonical, allowed.identity);
    } catch {
      // Root unavailable; skip.
    }
  }
  if (canonicalRoots.length === 0) {
    throw new ArtifactError("unavailable", "Thread workspace directory is unavailable.");
  }

  const candidate = isAbsolute(inputPath) ? resolve(inputPath) : resolve(canonicalRoots[0]!, inputPath);
  let matchedRoot: string | undefined;
  for (const root of canonicalRoots) {
    if (isWithinRoot(root, candidate)) {
      matchedRoot = root;
      break;
    }
  }
  if (!matchedRoot) {
    // Also check symlinked alias of candidate's parent ONLY to give accurate error vs containment denial:
    // if the lexical candidate itself is outside allowedRoots, deny immediately without touching disk.
    throw new ArtifactError("denied", "Artifact path is outside the allowed thread workspace.");
  }

  const relFromRoot = relative(matchedRoot, candidate);
  const parts = relFromRoot === "" ? [] : relFromRoot.split(/[\\/]/).filter(Boolean);
  for (const seg of parts) {
    if (!validProjectComponent(seg) || deniedProjectComponent(seg)) {
      throw new ArtifactError("denied", "Artifact path references a restricted path component.");
    }
  }

  const identity = identities.get(matchedRoot);
  return { root: matchedRoot, ...(identity && { identity }), parts, absPath: candidate };
}

function openArtifactRoot(target: { root: string; identity?: DirectoryIdentity }): number {
  try {
    return openProjectRoot(target.root, target.identity);
  } catch (error) {
    if (error instanceof RootChangedError) throw new ArtifactError("unavailable", "Thread workspace directory is unavailable.");
    throw error;
  }
}

/** Resolves a caller-supplied path inside one of the thread's allowed canonical roots without following symlinks. */
export function resolveArtifactPath(inputPath: string, allowedRoots: readonly AllowedRoot[]): string {
  const target = resolveContainedTarget(inputPath, allowedRoots);
  const rootFd = openArtifactRoot(target);
  try {
    const parentParts = target.parts.slice(0, -1);
    const leaf = target.parts.at(-1);
    const parentFd = parentParts.length > 0 ? openBelow(rootFd, parentParts, true) : rootFd;
    try {
      if (leaf !== undefined) {
        const kind = entryKind(parentFd, leaf);
        if (kind === undefined) {
          // Distinguishes symlink / special file from ENOENT.
          throw new ArtifactError("denied", "Artifact source path must be a regular file or directory (not a symbolic link).");
        }
      }
      return target.absPath;
    } finally {
      if (parentFd !== rootFd) closeSync(parentFd);
    }
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    if (error instanceof FileLookupError) {
      // ENOENT=2, ENOTDIR=20, ELOOP=62(darwin)/40(linux), EACCES=13
      if (error.errno === 2) throw new ArtifactError("not_found", "Artifact source path does not exist.");
      throw new ArtifactError("denied", "Artifact source path is not accessible or traverses a symbolic link.");
    }
    throw new ArtifactError("not_found", "Artifact source path does not exist.");
  } finally {
    closeSync(rootFd);
  }
}

/** Reads at most `maxBytes` from an already-opened non-blocking regular file descriptor. */
function readFdBounded(fd: number, maxBytes: number, tooLargeMsg: string): Uint8Array {
  const reportedSize = regularFileSize(fd);
  if (reportedSize > maxBytes) {
    throw new ArtifactError("too_large", tooLargeMsg);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const buf = new Uint8Array(Math.min(READ_CHUNK_BYTES, Math.max(1024, maxBytes + 1)));
  for (;;) {
    const n = readSync(fd, buf, 0, buf.byteLength, null);
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) {
      throw new ArtifactError("too_large", tooLargeMsg);
    }
    chunks.push(buf.slice(0, n));
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** Validates UTF-8 text and rejects NUL bytes / binary files for single-file artifacts. */
export function assertUtf8Text(bytes: Uint8Array): void {
  if (bytes.byteLength > MAX_ARTIFACT_FILE_BYTES) {
    throw new ArtifactError("too_large", `Artifact exceeds the ${MAX_ARTIFACT_FILE_BYTES} byte single-file limit.`);
  }
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0) {
      throw new ArtifactError(
        "unsupported_content",
        "Binary files cannot be published directly; place them in a directory with index.html and publish as a site.",
      );
    }
  }
  try {
    utf8Decoder.decode(bytes);
  } catch {
    throw new ArtifactError(
      "unsupported_content",
      "Single-file artifacts must be valid UTF-8 text; wrap binary assets in a site directory.",
    );
  }
}

// ── Deterministic POSIX ustar + PAX tar builder & strict validator ───────────

function writeAscii(target: Uint8Array, offset: number, length: number, text: string): void {
  const bytes = encoder.encode(text);
  target.set(bytes.subarray(0, length), offset);
}

function writeOctal(target: Uint8Array, offset: number, length: number, value: number): void {
  const digits = value.toString(8).padStart(length - 1, "0");
  if (digits.length > length - 1) {
    throw new ArtifactError("too_large", "Tar numeric field overflow.");
  }
  writeAscii(target, offset, length - 1, digits);
  target[offset + length - 1] = 0;
}

function makeHeaderBlock(name: string, prefix: string, size: number, typeflag: number): Uint8Array {
  const header = new Uint8Array(512);
  writeAscii(header, 0, 100, name);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0); // deterministic mtime = 0
  header.fill(0x20, 148, 156); // spaces while computing checksum
  header[156] = typeflag;
  writeAscii(header, 257, 6, "ustar\0");
  writeAscii(header, 263, 2, "00");
  if (prefix) writeAscii(header, 345, 155, prefix);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i]!;
  const chk = `${sum.toString(8).padStart(6, "0")}\0 `;
  writeAscii(header, 148, 8, chk);
  return header;
}

function buildPaxPathRecord(memberPath: string): Uint8Array {
  const suffix = ` path=${memberPath}\n`;
  const suffixBytes = encoder.encode(suffix).byteLength;
  let total = suffixBytes + 1;
  for (;;) {
    const lenDigits = String(total).length;
    if (lenDigits + suffixBytes === total) break;
    total = lenDigits + suffixBytes;
  }
  return encoder.encode(`${total}${suffix}`);
}

function splitUstarPath(memberPath: string): { name: string; prefix: string } | null {
  const fullBytes = encoder.encode(memberPath);
  if (fullBytes.byteLength <= 100) {
    return { name: memberPath, prefix: "" };
  }
  let idx = memberPath.lastIndexOf("/");
  while (idx > 0) {
    const prefix = memberPath.slice(0, idx);
    const name = memberPath.slice(idx + 1);
    if (encoder.encode(prefix).byteLength <= 155 && encoder.encode(name).byteLength <= 100) {
      return { name, prefix };
    }
    idx = memberPath.lastIndexOf("/", idx - 1);
  }
  return null;
}

function asciiFallbackName(memberPath: string, index: number): string {
  const base = basename(memberPath).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  const trimmed = base.slice(0, 72);
  return trimmed ? `pax_${index}_${trimmed}` : `pax_member_${index}`;
}

/** Builds a deterministic uncompressed POSIX ustar/PAX tar archive from regular file members. */
export function buildSiteTar(members: readonly TarMember[]): {
  tar: Uint8Array;
  entry: string;
  files: number;
  contentBytes: number;
} {
  if (members.length === 0) {
    throw new ArtifactError("invalid", "Site artifact must contain at least one file.");
  }
  if (members.length > MAX_ARTIFACT_SITE_FILES) {
    throw new ArtifactError("too_large", `Site exceeds the ${MAX_ARTIFACT_SITE_FILES} file limit.`);
  }

  const sorted = [...members].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const seen = new Set<string>();
  let contentBytes = 0;

  for (const m of sorted) {
    if (!isControlFreeRelativePath(m.path)) {
      throw new ArtifactError("invalid", "Site member path is invalid.");
    }
    if (seen.has(m.path)) {
      throw new ArtifactError("invalid", "Site archive contains duplicate member paths.");
    }
    seen.add(m.path);
    contentBytes += m.bytes.byteLength;
    if (contentBytes > MAX_ARTIFACT_SITE_CONTENT_BYTES) {
      throw new ArtifactError("too_large", `Site content exceeds the ${MAX_ARTIFACT_SITE_CONTENT_BYTES} byte limit.`);
    }
  }

  const entry = resolveSiteEntry([...seen]);

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  const pushChunk = (chunk: Uint8Array) => {
    totalBytes += chunk.byteLength;
    if (totalBytes + 1024 > MAX_ARTIFACT_SITE_ARCHIVE_BYTES) {
      throw new ArtifactError("too_large", `Site archive exceeds the ${MAX_ARTIFACT_SITE_ARCHIVE_BYTES} byte limit.`);
    }
    chunks.push(chunk);
  };

  for (let i = 0; i < sorted.length; i++) {
    const m = sorted[i]!;
    const split = splitUstarPath(m.path);
    if (split) {
      pushChunk(makeHeaderBlock(split.name, split.prefix, m.bytes.byteLength, 0x30)); // '0'
    } else {
      const pax = buildPaxPathRecord(m.path);
      pushChunk(makeHeaderBlock("PaxHeaders", "", pax.byteLength, 0x78)); // 'x'
      pushChunk(pax);
      const paxPad = (512 - (pax.byteLength % 512)) % 512;
      if (paxPad > 0) pushChunk(new Uint8Array(paxPad));
      // Pure ASCII fallback name guarantees valid UTF-8 in the 100-byte ustar name field.
      const fallbackName = asciiFallbackName(m.path, i);
      pushChunk(makeHeaderBlock(fallbackName, "", m.bytes.byteLength, 0x30));
    }
    if (m.bytes.byteLength > 0) {
      pushChunk(m.bytes);
      const pad = (512 - (m.bytes.byteLength % 512)) % 512;
      if (pad > 0) pushChunk(new Uint8Array(pad));
    }
  }

  // Two 512-byte zero blocks terminate a tar archive.
  chunks.push(new Uint8Array(1024));
  totalBytes += 1024;
  if (totalBytes > MAX_ARTIFACT_SITE_ARCHIVE_BYTES) {
    throw new ArtifactError("too_large", `Site archive exceeds the ${MAX_ARTIFACT_SITE_ARCHIVE_BYTES} byte limit.`);
  }

  const tar = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    tar.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { tar, entry, files: sorted.length, contentBytes };
}

function resolveSiteEntry(paths: readonly string[]): string {
  if (paths.includes("index.html")) return "index.html";
  const rootHtml = paths.filter((p) => !p.includes("/") && HTML_EXTENSIONS.has(extname(p).toLowerCase()));
  if (rootHtml.length === 1 && isArtifactEntryPath(rootHtml[0])) {
    return rootHtml[0]!;
  }
  throw new ArtifactError(
    "invalid",
    "Site must contain index.html or a single root .html/.htm entry file.",
  );
}

function isZeroBlock(buf: Uint8Array, offset: number): boolean {
  for (let i = 0; i < 512; i++) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

function decodeUtf8Strict(bytes: Uint8Array, label: string): string {
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    throw new ArtifactError("invalid", `Tar archive contains invalid UTF-8 in ${label}.`);
  }
}

function readTarString(buf: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const max = offset + length;
  while (end < max && buf[end] !== 0) end++;
  return decodeUtf8Strict(buf.subarray(offset, end), "header field");
}

function parseTarOctal(buf: Uint8Array, offset: number, length: number): number {
  const raw = readTarString(buf, offset, length).trim();
  if (raw === "") return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new ArtifactError("invalid", "Tar archive contains a malformed numeric field.");
  }
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ArtifactError("invalid", "Tar archive numeric field out of range.");
  }
  return value;
}

function verifyTarChecksum(buf: Uint8Array, offset: number): boolean {
  const expected = parseTarOctal(buf, offset + 148, 8);
  let unsignedSum = 0;
  for (let i = 0; i < 512; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : buf[offset + i]!;
    unsignedSum += byte;
  }
  return unsignedSum === expected;
}

function parsePaxPath(data: Uint8Array): string | undefined {
  let pos = 0;
  let foundPath: string | undefined;
  while (pos < data.byteLength) {
    let space = pos;
    while (space < data.byteLength && data[space] !== 0x20) space++;
    if (space >= data.byteLength) throw new ArtifactError("invalid", "Malformed PAX header.");
    const lenStr = decodeUtf8Strict(data.subarray(pos, space), "PAX length");
    if (!/^[0-9]+$/.test(lenStr)) throw new ArtifactError("invalid", "Malformed PAX record length.");
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isSafeInteger(recLen) || recLen <= space - pos + 1 || pos + recLen > data.byteLength) {
      throw new ArtifactError("invalid", "Truncated or malformed PAX record.");
    }
    const recBytes = data.subarray(space + 1, pos + recLen);
    if (recBytes[recBytes.byteLength - 1] !== 0x0a) throw new ArtifactError("invalid", "PAX record missing newline.");
    const recText = decodeUtf8Strict(recBytes.subarray(0, recBytes.byteLength - 1), "PAX record");
    const eq = recText.indexOf("=");
    if (eq !== -1) {
      const key = recText.slice(0, eq);
      const val = recText.slice(eq + 1);
      if (key === "path") foundPath = val;
    }
    pos += recLen;
  }
  return foundPath;
}

/** Strictly validates an uncompressed `.tar` archive in memory without extracting to disk. */
export function validateSiteTar(tar: Uint8Array): { entry: string; files: number; contentBytes: number } {
  if (tar.byteLength === 0 || tar.byteLength % 512 !== 0) {
    throw new ArtifactError("invalid", "Site tar archive must be non-empty and 512-byte aligned.");
  }
  if (tar.byteLength > MAX_ARTIFACT_SITE_ARCHIVE_BYTES) {
    throw new ArtifactError("too_large", `Site archive exceeds the ${MAX_ARTIFACT_SITE_ARCHIVE_BYTES} byte limit.`);
  }

  let offset = 0;
  let paxPath: string | undefined;
  let files = 0;
  let contentBytes = 0;
  const seen = new Set<string>();

  while (offset + 512 <= tar.byteLength) {
    if (isZeroBlock(tar, offset)) {
      if (paxPath !== undefined) throw new ArtifactError("invalid", "Dangling PAX header at end of tar.");
      // Ensure all trailing bytes after EOF zero block are zero (no uninspected trailing payload).
      for (let tail = offset + 512; tail < tar.byteLength; tail++) {
        if (tar[tail] !== 0) {
          throw new ArtifactError("invalid", "Tar archive contains non-zero trailing data after EOF.");
        }
      }
      break;
    }
    if (!verifyTarChecksum(tar, offset)) {
      throw new ArtifactError("invalid", "Tar header checksum mismatch.");
    }

    const size = parseTarOctal(tar, offset + 124, 12);
    const typeflag = tar[offset + 156]!;
    const dataStart = offset + 512;
    const paddedSize = Math.ceil(size / 512) * 512;
    if (dataStart + paddedSize > tar.byteLength) {
      throw new ArtifactError("invalid", "Tar member extends past end of archive.");
    }

    if (typeflag === 0x78) {
      if (paxPath !== undefined) throw new ArtifactError("invalid", "Consecutive PAX headers are not allowed.");
      if (size > 16 * 1024) throw new ArtifactError("invalid", "PAX header exceeds size limit.");
      paxPath = parsePaxPath(tar.subarray(dataStart, dataStart + size));
      offset = dataStart + paddedSize;
      continue;
    }

    const rawName = readTarString(tar, offset, 100);
    const hasUstarMagic =
      tar[offset + 257] === 0x75 &&
      tar[offset + 258] === 0x73 &&
      tar[offset + 259] === 0x74 &&
      tar[offset + 260] === 0x61 &&
      tar[offset + 261] === 0x72 &&
      (tar[offset + 262] === 0x00 || tar[offset + 262] === 0x20);
    const rawPrefix = hasUstarMagic ? readTarString(tar, offset + 345, 155) : "";
    const combined = paxPath ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    paxPath = undefined;

    const normalized = combined.startsWith("./") ? combined.slice(2) : combined;

    if (typeflag === 0x35) {
      if (size !== 0) throw new ArtifactError("invalid", "Tar directory entry must have zero size.");
      const dirClean = normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
      if (dirClean !== "" && dirClean !== "." && !isControlFreeRelativePath(dirClean)) {
        throw new ArtifactError("invalid", "Tar archive contains an invalid directory path.");
      }
      offset = dataStart + paddedSize;
      continue;
    }

    if (typeflag !== 0x30 && typeflag !== 0x00) {
      throw new ArtifactError("invalid", `Tar archive contains unsupported member type (${typeflag}).`);
    }

    if (!isControlFreeRelativePath(normalized)) {
      throw new ArtifactError("invalid", "Tar archive contains an unsafe or invalid member path.");
    }
    for (const seg of normalized.split("/")) {
      if (deniedProjectComponent(seg)) {
        throw new ArtifactError("denied", "Tar archive contains a restricted file path.");
      }
    }
    if (seen.has(normalized)) {
      throw new ArtifactError("invalid", "Tar archive contains duplicate member paths.");
    }
    seen.add(normalized);
    files += 1;
    if (files > MAX_ARTIFACT_SITE_FILES) {
      throw new ArtifactError("too_large", `Site exceeds the ${MAX_ARTIFACT_SITE_FILES} file limit.`);
    }
    contentBytes += size;
    if (contentBytes > MAX_ARTIFACT_SITE_CONTENT_BYTES) {
      throw new ArtifactError("too_large", `Site content exceeds the ${MAX_ARTIFACT_SITE_CONTENT_BYTES} byte limit.`);
    }

    offset = dataStart + paddedSize;
  }

  if (paxPath !== undefined) {
    throw new ArtifactError("invalid", "Dangling PAX header at end of tar.");
  }
  if (files === 0) {
    throw new ArtifactError("invalid", "Site tar archive contains no regular files.");
  }

  const entry = resolveSiteEntry([...seen]);
  return { entry, files, contentBytes };
}

// ── Automatic 2-file `site` wrapper for single image / PDF files ─────────────

export function wrapMediaAsSite(filename: string, bytes: Uint8Array, title?: string): PackedArtifact {
  const ext = extname(filename).toLowerCase();
  if (!MEDIA_EXTENSIONS.has(ext)) {
    throw new ArtifactError("unsupported_content", `Unsupported media extension ${ext || "(none)"}.`);
  }
  if (bytes.byteLength > MAX_ARTIFACT_SITE_CONTENT_BYTES - 16 * 1024) {
    throw new ArtifactError("too_large", "Media file exceeds site artifact size limit.");
  }
  const assetName = sanitizeAssetFilename(filename, ext);
  const displayTitle = normalizeArtifactTitle(title || basename(filename)) || assetName;
  const safeTitle = escapeHtml(displayTitle);
  const safeSrc = escapeHtml(encodeURIComponent(assetName));

  const bodyHtml =
    ext === ".pdf"
      ? `<iframe class="pdf" src="./${safeSrc}" title="${safeTitle}"></iframe>`
      : `<main class="stage"><img src="./${safeSrc}" alt="${safeTitle}" /></main>`;

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: var(--background, #fbfaf9); color: var(--text-body, #1d1d1c); font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, sans-serif); }
  .stage { display: flex; align-items: center; justify-content: center; min-height: 100%; padding: 16px; box-sizing: border-box; }
  .stage img { max-width: 100%; max-height: calc(100vh - 32px); object-fit: contain; border-radius: 8px; }
  .pdf { border: 0; width: 100%; height: 100%; display: block; }
</style>
</head>
<body>${bodyHtml}</body>
</html>
`;

  const built = buildSiteTar([
    { path: "index.html", bytes: encoder.encode(indexHtml) },
    { path: assetName, bytes },
  ]);

  return {
    artifactKind: "site",
    entry: built.entry,
    files: built.files,
    bytes: built.tar.byteLength,
    plaintext: built.tar,
    sha256: b64u(sha256(built.tar)),
    replies: true,
    defaultTitle: displayTitle,
    warnings: [],
  };
}

function packDirectoryFdAsSite(dirFd: number, dirLabel: string): PackedArtifact {
  const members: TarMember[] = [];
  const warnings: string[] = [];
  let suppressedWarnings = 0;
  let contentBytes = 0;
  let visitedEntries = 0;

  const warn = (msg: string) => {
    if (warnings.length < MAX_PACK_WARNINGS) warnings.push(msg);
    else suppressedWarnings += 1;
  };

  const walk = (parentFd: number, relDir: string, depth: number) => {
    if (depth > MAX_SITE_WALK_DEPTH) {
      throw new ArtifactError("too_large", `Site directory exceeds maximum nesting depth of ${MAX_SITE_WALK_DEPTH}.`);
    }
    const items: { name: string | null; kind: "directory" | "file" | undefined }[] = [];
    for (const item of entries(parentFd)) {
      visitedEntries += 1;
      if (visitedEntries > MAX_SITE_WALK_ENTRIES) {
        throw new ArtifactError("too_large", `Site directory exceeds the ${MAX_SITE_WALK_ENTRIES} entry scan limit.`);
      }
      items.push(item);
    }
    items.sort((a, b) => {
      const an = a.name ?? "";
      const bn = b.name ?? "";
      return an < bn ? -1 : an > bn ? 1 : 0;
    });

    for (const item of items) {
      if (item.name === null || !validProjectComponent(item.name)) {
        warn(`skipped invalid name in ${relDir || "."}`);
        continue;
      }
      const name = item.name;
      if (deniedProjectComponent(name)) {
        if (name.toLowerCase() === ".git") continue;
        throw new ArtifactError("denied", "Site directory contains a restricted credential file.");
      }
      const relPath = relDir ? `${relDir}/${name}` : name;
      if (item.kind === undefined) {
        warn(`skipped symlink or special file: ${relPath}`);
        continue;
      }
      if (item.kind === "directory") {
        let childFd: number;
        try {
          childFd = openBelow(parentFd, [name], true);
        } catch {
          warn(`skipped inaccessible directory: ${relPath}`);
          continue;
        }
        try {
          walk(childFd, relPath, depth + 1);
        } finally {
          closeSync(childFd);
        }
        continue;
      }
      if (members.length >= MAX_ARTIFACT_SITE_FILES) {
        throw new ArtifactError("too_large", `Site exceeds the ${MAX_ARTIFACT_SITE_FILES} file limit.`);
      }
      let fileFd: number;
      try {
        fileFd = openBelow(parentFd, [name], false);
      } catch {
        warn(`skipped symlink or unreadable file: ${relPath}`);
        continue;
      }
      let data: Uint8Array;
      try {
        const remaining = MAX_ARTIFACT_SITE_CONTENT_BYTES - contentBytes;
        data = readFdBounded(
          fileFd,
          remaining,
          `Site content exceeds the ${MAX_ARTIFACT_SITE_CONTENT_BYTES} byte limit.`,
        );
      } finally {
        closeSync(fileFd);
      }
      contentBytes += data.byteLength;
      members.push({ path: relPath, bytes: data });
    }
  };

  walk(dirFd, "", 0);
  if (suppressedWarnings > 0) {
    warnings.push(`...and ${suppressedWarnings} more skipped entries`);
  }
  const built = buildSiteTar(members);
  const dirTitle = normalizeArtifactTitle(dirLabel) || "Site artifact";

  return {
    artifactKind: "site",
    entry: built.entry,
    files: built.files,
    bytes: built.tar.byteLength,
    plaintext: built.tar,
    sha256: b64u(sha256(built.tar)),
    replies: true,
    defaultTitle: dirTitle,
    warnings,
  };
}

/** Walks a local directory deterministically using held O_NOFOLLOW FDs (skipping symlinks and .git) and packs it into an uncompressed `site` tar. */
export function packDirectoryAsSite(dirPath: string): PackedArtifact {
  const canonical = realpathSync(dirPath);
  const dirFd = openProjectRoot(canonical);
  try {
    return packDirectoryFdAsSite(dirFd, basename(canonical));
  } finally {
    closeSync(dirFd);
  }
}

export interface PackInput {
  path?: string;
  content?: string;
  kind?: ArtifactKind;
  title?: string;
  allowedRoots: readonly AllowedRoot[];
}

/** Validates and packs either an inline content string or a workspace-contained file/directory via FD-confined O_NOFOLLOW reads. */
export function packArtifact(input: PackInput): PackedArtifact {
  const hasPath = input.path !== undefined;
  const hasContent = input.content !== undefined;
  if (hasPath === hasContent) {
    throw new ArtifactError("invalid", "Exactly one of path or content must be provided.");
  }
  if (input.kind !== undefined && !(ARTIFACT_KINDS as readonly string[]).includes(input.kind)) {
    throw new ArtifactError("invalid", `Artifact kind must be one of ${ARTIFACT_KINDS.join(", ")}.`);
  }

  if (hasContent) {
    if (typeof input.content !== "string") {
      throw new ArtifactError("invalid", "Artifact content must be a string.");
    }
    const kind: ArtifactKind = input.kind ?? "markdown";
    if (kind === "site") {
      throw new ArtifactError("invalid", "Site artifacts require a directory, .tar archive, or media file path.");
    }
    const bytes = encoder.encode(input.content);
    assertUtf8Text(bytes);
    const defaultTitle = normalizeArtifactTitle(input.title || "Untitled artifact") || "Untitled artifact";
    return {
      artifactKind: kind,
      bytes: bytes.byteLength,
      plaintext: bytes,
      sha256: b64u(sha256(bytes)),
      replies: kind === "html",
      defaultTitle,
      warnings: [],
    };
  }

  const target = resolveContainedTarget(input.path!, input.allowedRoots);
  const rootFd = openArtifactRoot(target);
  try {
    const parentParts = target.parts.slice(0, -1);
    const leaf = target.parts.at(-1);
    const parentFd = parentParts.length > 0 ? openBelow(rootFd, parentParts, true) : rootFd;
    try {
      let targetKind: "directory" | "file";
      if (leaf === undefined) {
        targetKind = "directory";
      } else {
        const k = entryKind(parentFd, leaf);
        if (k === undefined) {
          throw new ArtifactError("denied", "Artifact source path must not be a symbolic link or special file.");
        }
        targetKind = k;
      }

      if (targetKind === "directory") {
        if (input.kind !== undefined && input.kind !== "site") {
          throw new ArtifactError("invalid", "A directory can only be published as a site artifact.");
        }
        const dirFd = leaf === undefined ? openBelow(rootFd, [], true) : openBelow(parentFd, [leaf], true);
        try {
          return packDirectoryFdAsSite(dirFd, basename(target.absPath));
        } finally {
          closeSync(dirFd);
        }
      }

      const fileFd = openBelow(parentFd, [leaf!], false);
      try {
        const ext = extname(leaf!).toLowerCase();
        const baseName = leaf!;

        if (ext === ".tar") {
          if (input.kind !== undefined && input.kind !== "site") {
            throw new ArtifactError("invalid", "A .tar archive can only be published as a site artifact.");
          }
          const tar = readFdBounded(
            fileFd,
            MAX_ARTIFACT_SITE_ARCHIVE_BYTES,
            `Site archive exceeds the ${MAX_ARTIFACT_SITE_ARCHIVE_BYTES} byte limit.`,
          );
          const validated = validateSiteTar(tar);
          return {
            artifactKind: "site",
            entry: validated.entry,
            files: validated.files,
            bytes: tar.byteLength,
            plaintext: tar,
            sha256: b64u(sha256(tar)),
            replies: true,
            defaultTitle: normalizeArtifactTitle(baseName.replace(/\.tar$/i, "")) || "Site artifact",
            warnings: [],
          };
        }

        if (MEDIA_EXTENSIONS.has(ext) && (input.kind === undefined || input.kind === "site")) {
          const data = readFdBounded(
            fileFd,
            MAX_ARTIFACT_SITE_CONTENT_BYTES,
            "Media file exceeds site size limit.",
          );
          return wrapMediaAsSite(baseName, data, input.title);
        }

        const inferredKind: ArtifactKind = input.kind
          ?? (HTML_EXTENSIONS.has(ext) ? "html" : MARKDOWN_EXTENSIONS.has(ext) ? "markdown" : "text");

        if (inferredKind === "site") {
          throw new ArtifactError("invalid", "Site artifacts require a directory, .tar archive, or supported image/PDF file.");
        }
        const bytes = readFdBounded(
          fileFd,
          MAX_ARTIFACT_FILE_BYTES,
          `Artifact exceeds the ${MAX_ARTIFACT_FILE_BYTES} byte single-file limit.`,
        );
        assertUtf8Text(bytes);
        return {
          artifactKind: inferredKind,
          bytes: bytes.byteLength,
          plaintext: bytes,
          sha256: b64u(sha256(bytes)),
          replies: inferredKind === "html",
          defaultTitle: normalizeArtifactTitle(baseName) || "Untitled artifact",
          warnings: [],
        };
      } finally {
        closeSync(fileFd);
      }
    } finally {
      if (parentFd !== rootFd) closeSync(parentFd);
    }
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    if (error instanceof FileLookupError) {
      if (error.errno === 2) throw new ArtifactError("not_found", "Artifact source path does not exist.");
      throw new ArtifactError("denied", "Artifact source path is inaccessible or traverses a symbolic link.");
    }
    throw error;
  } finally {
    closeSync(rootFd);
  }
}
