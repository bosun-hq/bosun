import { canonicalBytes } from "@bosun/crypto";
import { ProtocolError } from "@bosun/protocol";
import type { CommandClient } from "../commands/client";
import type { FileRequest } from "../commands/file-results";
import type { ClientIdentityPort } from "../identity";
import { verifyAttachment } from "./attachments";
import { highlightFile } from "./file-highlighting";
import { releasePreview, type FileNode, type FilePreview, type FilePreviewSource } from "./files";
import { detectMagicFile, validateRasterBytes } from "./media-safety";
import { maxPdfInput, previewPdf, type PdfRasterizer } from "./pdf-preview";
import type { ConnectionState } from "./types";

export type VerifiedProjectBlob = { bytes: Uint8Array; digest: string; truncated: boolean };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const invalid = () => new ProtocolError("invalid", "Invalid project file result");
const cancelled = () => new ProtocolError("cancelled", "File read cancelled");

function orderedBytes(a: Uint8Array, b: Uint8Array): number {
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return a.length - b.length;
}

function decodeText(bytes: Uint8Array): string {
  try {
    const text = decoder.decode(bytes);
    if (!text.includes("\0")) return text;
  } catch { /* Invalid UTF-8. */ }
  throw invalid();
}

function decodeTree(bytes: Uint8Array, truncated: boolean, rootPath = ""): FileNode[] {
  let tree: unknown;
  try { tree = JSON.parse(decodeText(bytes)); } catch { throw invalid(); }
  let count = 0;
  function entries(raw: unknown, parent: string, depth: number): FileNode[] {
    if (!Array.isArray(raw) || raw.length + count > 2000 || (depth > 16 && raw.length)) throw invalid();
    let previous: { kind: FileNode["kind"]; name: Uint8Array } | undefined;
    const names = new Set<string>();
    return raw.map((entry: unknown) => {
      if (++count > 2000 || typeof entry !== "object" || entry === null || Array.isArray(entry)) throw invalid();
      const { kind, name, children, truncated: partial } = entry as Record<string, unknown>;
      if ((kind !== "file" && kind !== "directory") || typeof name !== "string" || !name ||
          name === "." || name === ".." || /[/\\\0]/.test(name) || names.has(name)) throw invalid();
      const encoded = encoder.encode(name);
      if (decoder.decode(encoded) !== name) throw invalid();
      if (previous && (previous.kind === "file" && kind === "directory" ||
          previous.kind === kind && orderedBytes(previous.name, encoded) >= 0)) throw invalid();
      previous = { kind, name: encoded };
      names.add(name);
      const path = parent ? `${parent}/${name}` : name;
      if (kind === "file" && Object.keys(entry).length === 2) return { name, path, kind };
      if (kind === "directory" && Object.keys(entry).length === 4 && typeof partial === "boolean" && (!partial || truncated)) {
        return { name, path, kind, truncated: partial, children: entries(children, path, depth + 1) };
      }
      throw invalid();
    });
  }
  const nodes = entries(tree, rootPath, 1);
  if (orderedBytes(canonicalBytes(tree), bytes) !== 0) throw invalid();
  return nodes;
}

const rasterExtensions = /\.(?:png|jpe?g|gif|webp)$/i;
const pdfHeader = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

/** The file tab owns the lifetime of verified, in-memory preview handles. */
export class LiveFilePreviews implements FilePreviewSource {
  constructor(
    private readonly identity: Pick<ClientIdentityPort, "recordContext">,
    private readonly commands: Pick<CommandClient, "readFile">,
    private readonly connection: () => ConnectionState,
    private readonly rasterizePdf?: PdfRasterizer,
  ) {}

  async listFiles(thread: string, signal?: AbortSignal, path = ""): Promise<FileNode[]> {
    const { bytes, truncated } = await this.read({ op: "fs.listTree", thread, path }, signal);
    try { return decodeTree(bytes, truncated, path); } finally { bytes.fill(0); }
  }

  async readProjectBlob(
    thread: string,
    path: string,
    signal?: AbortSignal,
    onProgress?: (loadedBytes: number, totalBytes?: number) => void,
  ): Promise<VerifiedProjectBlob> {
    const blob = await this.read({ op: "fs.readBlob", thread, path }, signal, onProgress);
    const digest = [...blob.digest].map(value => value.toString(16).padStart(2, "0")).join("");
    const copy = new Uint8Array(blob.bytes);
    blob.bytes.fill(0);
    return { bytes: copy, digest, truncated: blob.truncated };
  }

  async readFile(
    thread: string,
    path: string,
    signal?: AbortSignal,
    onProgress?: (loadedBytes: number, totalBytes?: number) => void,
  ): Promise<FilePreview> {
    if (/\.pdf$/i.test(path)) {
      const pdf = await this.readPdf(thread, path, signal, onProgress);
      if (pdf) return pdf;
    }
    const preview = await this.read({ op: "fs.readFile", thread, path }, signal, onProgress);
    if (preview.format === "utf8") {
      try {
        const format = /\.(?:md|markdown)$/i.test(path) ? "markdown" : "code";
        const text = decodeText(preview.bytes);
        const lines = format === "code" && !preview.truncated ? highlightFile(path, text, preview.bytes.length) : undefined;
        return { kind: "text", text, format, truncated: preview.truncated, ...(lines && { lines }) };
      } finally { preview.bytes.fill(0); }
    }
    if (!rasterExtensions.test(path)) return { kind: "binary" };
    const blob = await this.read({ op: "fs.readBlob", thread, path }, signal, onProgress);
    try {
      const validated = validateRasterBytes(blob.bytes, path);
      if (!validated.ok) {
        if (validated.code === "mismatch") throw new ProtocolError("invalid", validated.message);
        if (validated.code === "too_many_pixels" || validated.code === "too_many_frames") {
          throw new ProtocolError("too_large", validated.message);
        }
        return { kind: "binary" };
      }
      const digest = [...blob.digest].map(value => value.toString(16).padStart(2, "0")).join("");
      const image = await verifyAttachment(blob.bytes, digest, validated.mime);
      if (!image) throw invalid();
      const file: FilePreview = { kind: "raster", image, width: validated.width, height: validated.height };
      try {
        this.checkCurrent(thread, blob.target, blob.epoch, signal);
        return file;
      } catch (error) {
        releasePreview(file);
        throw error;
      }
    } finally { blob.bytes.fill(0); }
  }

  private async readPdf(
    thread: string,
    path: string,
    signal?: AbortSignal,
    onProgress?: (loadedBytes: number, totalBytes?: number) => void,
  ): Promise<FilePreview | undefined> {
    const blob = await this.read({ op: "fs.readBlob", thread, path }, signal, onProgress);
    try {
      // A checkout may contain plain text at this path, for example a Git LFS pointer.
      if (detectMagicFile(blob.bytes).kind !== "pdf" && !pdfHeader.every((byte, index) => blob.bytes[index] === byte)) return undefined;
      if (!this.rasterizePdf || blob.truncated || blob.bytes.length > maxPdfInput) {
        const copy = new Uint8Array(blob.bytes);
        const digest = [...blob.digest].map(value => value.toString(16).padStart(2, "0")).join("");
        return {
          kind: "binary",
          bytes: copy,
          digest,
          mime: "application/pdf",
          note: !this.rasterizePdf
            ? "当前平台暂不支持内嵌 PDF 预览，可保存后查看"
            : "此 PDF 超过内嵌渲染上限，可保存后查看",
        };
      }
      const preview = await previewPdf(blob.bytes, this.rasterizePdf, signal);
      try {
        this.checkCurrent(thread, blob.target, blob.epoch, signal);
        return preview;
      } catch (error) {
        releasePreview(preview);
        throw error;
      }
    } finally { blob.bytes.fill(0); }
  }

  private binding(thread: string): { target: string; epoch: number } {
    const { keyring, list } = this.identity.recordContext(thread);
    const { writer, current } = keyring;
    if (!writer || !current || list.requireActive(writer).role !== "machine") {
      throw new ProtocolError("not_found", "Thread writer is unavailable");
    }
    return { target: writer, epoch: current.fromEpoch };
  }

  private checkCurrent(thread: string, target: string, epoch: number, signal?: AbortSignal): void {
    if (signal?.aborted) throw cancelled();
    const current = this.binding(thread);
    if (current.target !== target || current.epoch !== epoch) throw new ProtocolError("stale", "File read epoch changed");
  }

  private async read(
    request: Omit<FileRequest, "epoch">,
    signal?: AbortSignal,
    onProgress?: (loadedBytes: number, totalBytes?: number) => void,
  ) {
    if (signal?.aborted) throw cancelled();
    if (this.connection() !== "connected") throw new ProtocolError("offline", "Project files are unavailable offline");
    const { target, epoch } = this.binding(request.thread);
    const result = await this.commands.readFile(target, { ...request, epoch }, signal, onProgress);
    try {
      this.checkCurrent(request.thread, target, epoch, signal);
      return { ...result, target, epoch };
    } catch (error) {
      result.bytes.fill(0);
      throw error;
    }
  }
}
