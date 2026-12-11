// Internal daemon filesystem API. Paths are relative to a canonical root supplied by local
// project authorization. No request or response from this module is a protocol message.
import { close, read } from "node:fs";
import type { DirectoryIdentity } from "../terminal/cwd.ts";
import { ProjectFileError, type FileJob, type FileJobResult, type FilePreview, type OpenFile, type ProjectTree } from "./types.ts";

export { ProjectFileError, type FilePreview, type ProjectTree, type TreeEntry } from "./types.ts";

export const TEXT_LIMIT = 1024 * 1024;
export const BLOB_LIMIT = 32 * 1024 * 1024;
export const BLOB_CHUNK_SIZE = 64 * 1024;

async function run(job: FileJob): Promise<Exclude<FileJobResult, { error: unknown }>> {
  // scripts/build-bosund.ts compiles both entries relative to their common src/
  // directory. The CLI lives at the BunFS root and the worker at files/worker.js.
  const entry = import.meta.dir.startsWith("/$bunfs/") ? "./files/worker.js" : "./worker.ts";
  const worker = new Worker(new URL(entry, import.meta.url));
  try {
    return await new Promise((resolve, reject) => {
      worker.addEventListener("message", ({ data }: MessageEvent<FileJobResult>) => {
        if ("error" in data) reject(new ProjectFileError(data.error));
        else resolve(data);
      }, { once: true });
      const failed = () => reject(new ProjectFileError("unavailable"));
      worker.addEventListener("error", failed, { once: true });
      worker.addEventListener("close", failed, { once: true });
      worker.postMessage(job);
    });
  } finally {
    worker.terminate();
  }
}

export async function listProjectTree(root: string, path = "", identity?: DirectoryIdentity): Promise<ProjectTree> {
  const result = await run({ operation: "tree", root, path, ...(identity && { identity }) });
  if (!("tree" in result)) throw new ProjectFileError("unavailable");
  return result.tree;
}

async function openFile(root: string, path: string, identity?: DirectoryIdentity): Promise<OpenFile> {
  const result = await run({ operation: "open", root, path, ...(identity && { identity }) });
  if (!("file" in result)) throw new ProjectFileError("unavailable");
  return result.file;
}

// Bun's file descriptors have no public async read/close API outside node:fs.
function closeFile(fd: number): Promise<void> {
  return new Promise((resolve, reject) => close(fd, (error) => error ? reject(new ProjectFileError("unavailable")) : resolve()));
}

async function readUpTo(fd: number, buffer: Uint8Array): Promise<Uint8Array> {
  let used = 0;
  while (used < buffer.length) {
    const count = await new Promise<number>((resolve, reject) => {
      read(fd, buffer, used, buffer.length - used, null, (error, count) => {
        if (error) reject(new ProjectFileError("unavailable"));
        else resolve(count);
      });
    });
    if (count === 0) break;
    used += count;
  }
  return buffer.subarray(0, used);
}

export async function readProjectFile(root: string, path: string, identity?: DirectoryIdentity): Promise<FilePreview> {
  const { fd } = await openFile(root, path, identity);
  try {
    const bytes = await readUpTo(fd, new Uint8Array(TEXT_LIMIT + 1));
    const truncated = bytes.length > TEXT_LIMIT;
    const preview = bytes.subarray(0, TEXT_LIMIT);
    if (!preview.includes(0)) {
      try {
        // A truncated preview may end in the middle of a valid UTF-8 character.
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(preview, { stream: truncated });
        return { kind: "text", text, truncated };
      } catch {
        // Invalid UTF-8 within the preview budget is binary.
      }
    }
    return { kind: "binary", truncated };
  } finally {
    await closeFile(fd);
  }
}

/** Yields raw byte chunks. A failure or early close invalidates a partial result. */
export async function* readProjectBlob(root: string, path: string, identity?: DirectoryIdentity): AsyncGenerator<Uint8Array> {
  const { fd, size } = await openFile(root, path, identity);
  try {
    if (size > BLOB_LIMIT) throw new ProjectFileError("too_large");
    let offset = 0;
    for (;;) {
      const bytes = await readUpTo(fd, new Uint8Array(BLOB_CHUNK_SIZE));
      if (!bytes.length) return;
      if (offset + bytes.length > BLOB_LIMIT) throw new ProjectFileError("too_large");
      yield bytes;
      offset += bytes.length;
    }
  } finally {
    await closeFile(fd);
  }
}
