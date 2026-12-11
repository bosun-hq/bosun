import { canonicalBytes } from "@bosun/crypto";
import { ProtocolError } from "@bosun/protocol";
import type { CommandClient } from "../commands/client";
import type { FileRequest, VerifiedFileResult } from "../commands/file-results";
import type { ClientIdentityPort } from "../identity";
import { verifyAttachment } from "./attachments";
import { highlightFile } from "./file-highlighting";
import { releasePreview, searchFiles, type FileMatch, type FileNode, type FilePreview, type FilePreviewSource, type FileSearchMode } from "./files";
import { detectMagicFile, validateRasterBytes } from "./media-safety";
import { maxPdfInput, previewPdf, type PdfRasterizer } from "./pdf-preview";
import type { ConnectionState } from "./types";

export type VerifiedProjectBlob = { bytes: Uint8Array; digest: string; truncated: boolean };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The §5.6 project path grammar: slash-separated, no empty, `.` or `..` component, no backslash or NUL, ≤ 4,096 bytes. */
function validProjectPath(path: string): boolean {
  return !!path && encoder.encode(path).length <= 4096 && !/[\\\0]/.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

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

/** Bounds of a content search over §5.6 reads. Every file costs one framed `fs.readFile` (a 1 MiB sample) through the
 * relay, so the search reads files one at a time, leaving the second read slot of the machine to the file preview. */
export type LiveSearchLimits = {
  readonly matches: number; readonly files: number; readonly bytes: number;
  readonly deadlineMs: number; readonly busyRetries: number; readonly busyDelayMs: number;
};
export const LIVE_SEARCH_LIMITS: LiveSearchLimits = {
  /** Same cap as the pure `searchFiles`. */
  matches: 100,
  /** Files read for one query, in tree order. */
  files: 200,
  /** Sampled text bytes read for one query. */
  bytes: 8 * 1024 * 1024,
  /** Wall time for one query; the matches found so far are returned when it runs out. */
  deadlineMs: 60_000,
  /** A `busy` read (the machine's two read slots are taken) waits and tries again this many times. */
  busyRetries: 20,
  busyDelayMs: 250,
};

/** Files whose content is never text worth reading for a search. */
const binaryExtensions = /\.(?:png|jpe?g|gif|webp|bmp|ico|icns|tiff?|heic|psd|pdf|zip|gz|tgz|bz2|xz|zst|7z|rar|jar|war|class|o|a|so|dylib|dll|exe|bin|wasm|woff2?|ttf|otf|eot|mp[34]|m4a|mov|avi|mkv|webm|wav|flac|ogg|sqlite3?|db|lockb)$/i;
/** Per-file outcomes that skip the file instead of ending the search (§5.5.2 shared read errors). */
const skippedReadErrors = new Set(["not_found", "denied", "too_large", "unavailable", "invalid_path", "invalid"]);

function filePaths(nodes: readonly FileNode[], into: string[] = []): string[] {
  for (const node of nodes) {
    if (node.kind === "directory") filePaths(node.children, into);
    else into.push(node.path);
  }
  return into;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(cancelled());
    const done = () => { signal.removeEventListener("abort", stop); resolve(); };
    const timer = setTimeout(done, ms);
    const stop = () => { clearTimeout(timer); reject(cancelled()); };
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** The file tab owns the lifetime of verified, in-memory preview handles. */
export class LiveFilePreviews implements FilePreviewSource {
  /** Replaced only by tests. */
  searchLimits: LiveSearchLimits = LIVE_SEARCH_LIMITS;
  private readonly access = new Set<(thread: string, refused: boolean) => void>();

  constructor(
    private readonly identity: Pick<ClientIdentityPort, "recordContext">,
    private readonly commands: Pick<CommandClient, "readFile">,
    private readonly connection: () => ConnectionState,
    private readonly rasterizePdf?: PdfRasterizer,
    private readonly machineName?: (machine: string) => string | undefined,
  ) {}

  /** Hears how each read of a thread's files ended: `refused` when the writer could not reach its directory. */
  watchWorktreeAccess(listener: (thread: string, refused: boolean) => void): () => void {
    this.access.add(listener);
    return () => { this.access.delete(listener); };
  }

  private reached(thread: string, refused: boolean): void {
    for (const listener of this.access) listener(thread, refused);
  }

  async listFiles(thread: string, signal?: AbortSignal, path = ""): Promise<FileNode[]> {
    const { bytes, truncated } = await this.read({ op: "fs.listTree", thread, path }, signal);
    try { return decodeTree(bytes, truncated, path); } finally { bytes.fill(0); }
  }

  /**
   * Searches the thread's registered project on its writer machine, only through §5.6 reads: `fs.listTree` for the
   * names, then capped `fs.readFile` samples for contents (`LIVE_SEARCH_LIMITS`). Files the writer refuses (denied, too
   * large, gone since the listing) are skipped. Aborting `signal` rejects with `cancelled`; running out of time while reading
   * files returns the matches found so far (before the listing arrives it is a `timeout`). A thread whose writer or epoch changed, or a lost connection, rejects.
   */
  async searchFiles(thread: string, query: string, mode: FileSearchMode, signal?: AbortSignal): Promise<FileMatch[]> {
    if (signal?.aborted) throw cancelled();
    if (!query.trim()) return [];
    const limits = this.searchLimits;
    const search = new AbortController();
    let timedOut = false;
    const stop = () => search.abort();
    signal?.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(() => { timedOut = true; search.abort(); }, limits.deadlineMs);
    try {
      const tree = await this.retryBusy(() => this.listFiles(thread, search.signal), search.signal);
      if (mode === "names") return searchFiles(tree, () => undefined, query, "names");
      const matches: FileMatch[] = [];
      let budget: number = limits.bytes;
      const paths = filePaths(tree).filter(path => !binaryExtensions.test(path)).slice(0, limits.files);
      for (const path of paths) {
        if (matches.length >= limits.matches || budget <= 0) break;
        let result: VerifiedFileResult;
        try {
          result = await this.retryBusy(() => this.read({ op: "fs.readFile", thread, path }, search.signal), search.signal);
        } catch (error) {
          if (signal?.aborted) throw cancelled();
          if (timedOut) break;
          if (error instanceof ProtocolError && skippedReadErrors.has(error.code)) continue;
          throw error;
        }
        try {
          if (result.format !== "utf8") continue;
          budget -= result.bytes.length;
          let text: string;
          try { text = decodeText(result.bytes); } catch { continue; }
          const name = path.slice(path.lastIndexOf("/") + 1);
          const found = searchFiles([{ name, path, kind: "file" }], () => ({ kind: "text", text, format: "code" }), query, "contents");
          matches.push(...found.slice(0, limits.matches - matches.length));
        } finally { result.bytes.fill(0); }
      }
      return matches;
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      if (timedOut) throw new ProtocolError("timeout", "File search timed out");
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
  }

  /** The source never starts programs on a machine: there is no wire operation for it. The desktop shell opens this
   * computer's projects in a local editor and other machines' projects over SSH (`editors.ts`); this answers with the
   * reason, shown as a message, instead of failing. */
  async openFileInEditor(thread: string, path: string): Promise<string> {
    let writer: string | undefined;
    try { writer = this.binding(thread).target; } catch { /* Unknown or unreadable thread. */ }
    if (!writer || !validProjectPath(path)) return "无法确定项目或文件位置";
    const name = this.machineName?.(writer);
    return `文件在 ${name || "线程所在的机器"} 上，实时连接不能在那台机器上启动编辑器`;
  }

  private async retryBusy<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await read();
      } catch (error) {
        if (!(error instanceof ProtocolError) || error.code !== "busy" || attempt >= this.searchLimits.busyRetries) throw error;
        await wait(this.searchLimits.busyDelayMs, signal);
      }
    }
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
    let result: Awaited<ReturnType<CommandClient["readFile"]>>;
    try {
      result = await this.commands.readFile(target, { ...request, epoch }, signal, onProgress);
    } catch (error) {
      if (error instanceof ProtocolError && (error.code === "unavailable" || error.code === "not_readable")) {
        this.reached(request.thread, true);
      }
      throw error;
    }
    this.reached(request.thread, false);
    try {
      this.checkCurrent(request.thread, target, epoch, signal);
      return { ...result, target, epoch };
    } catch (error) {
      result.bytes.fill(0);
      throw error;
    }
  }
}
