// Internal daemon filesystem API. Paths are relative to a canonical root supplied by local
// project authorization. No request or response from this module is a protocol message.
import { close, read } from "node:fs";
import type { DirectoryIdentity } from "../terminal/cwd.ts";
import { ProjectFileError, type FileJob, type FileJobResult, type FilePreview, type OpenFile, type ProjectTree } from "./types.ts";

export { ProjectFileError, type FilePreview, type ProjectTree, type TreeEntry } from "./types.ts";

export const TEXT_LIMIT = 1024 * 1024;
export const BLOB_LIMIT = 32 * 1024 * 1024;
export const BLOB_CHUNK_SIZE = 64 * 1024;
export const FILE_WORKER_POOL_MAX = 2;
export const FILE_WORKER_IDLE_MS = 30_000;

type FileJobSuccess = Exclude<FileJobResult, { error: unknown }>;
type WorkerResponse = FileJobResult | { id: number; result: FileJobResult };
type RefableWorker = Worker & { ref?: () => void; unref?: () => void };

interface QueuedJob {
  job: FileJob;
  resolve: (value: FileJobSuccess) => void;
  reject: (reason: unknown) => void;
}

interface PooledWorker {
  worker: RefableWorker;
  busy: boolean;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  current: {
    id: number;
    resolve: (value: FileJobSuccess) => void;
    reject: (reason: unknown) => void;
  } | undefined;
}

class FileWorkerPool {
  private readonly workers = new Set<PooledWorker>();
  private readonly queue: QueuedJob[] = [];
  private maxWorkers = FILE_WORKER_POOL_MAX;
  private idleMs = FILE_WORKER_IDLE_MS;
  private nextId = 1;
  private spawnedTotal = 0;

  stats(): { active: number; busy: number; queued: number; spawnedTotal: number } {
    let busy = 0;
    for (const slot of this.workers) if (slot.busy) busy++;
    return { active: this.workers.size, busy, queued: this.queue.length, spawnedTotal: this.spawnedTotal };
  }

  configure(options: { maxWorkers?: number; idleMs?: number; shutdown?: boolean } = {}): void {
    if (options.shutdown) this.shutdown();
    if (options.maxWorkers !== undefined) this.maxWorkers = Math.max(1, options.maxWorkers);
    if (options.idleMs !== undefined) this.idleMs = Math.max(0, options.idleMs);
  }

  shutdown(): void {
    for (const slot of [...this.workers]) this.destroy(slot);
    this.spawnedTotal = 0;
  }

  run(job: FileJob): Promise<FileJobSuccess> {
    return new Promise((resolve, reject) => {
      this.queue.push({ job, resolve, reject });
      this.drain();
    });
  }

  private spawn(): PooledWorker {
    // scripts/build-bosund.ts compiles both entries relative to their common src/
    // directory. The CLI lives at the BunFS root and the worker at files/worker.js.
    const entry = import.meta.dir.startsWith("/$bunfs/") ? "./files/worker.js" : "./worker.ts";
    const worker = new Worker(new URL(entry, import.meta.url), { ref: false }) as RefableWorker;
    const slot: PooledWorker = { worker, busy: false, idleTimer: undefined, current: undefined };
    this.workers.add(slot);
    this.spawnedTotal++;

    worker.addEventListener("message", ({ data }: MessageEvent<WorkerResponse>) => {
      const wrapped = "result" in data;
      const result = wrapped ? data.result : data;
      const current = slot.current;
      if (!current || (wrapped && data.id !== current.id)) {
        if ("file" in result) close(result.file.fd, () => {});
        return;
      }
      slot.current = undefined;
      slot.busy = false;
      if ("error" in result) current.reject(new ProjectFileError(result.error));
      else current.resolve(result);
      if (this.queue.length > 0) {
        this.drain();
      } else {
        worker.unref?.();
        this.scheduleIdle(slot);
      }
    });

    const failed = () => this.destroy(slot);
    worker.addEventListener("error", failed, { once: true });
    worker.addEventListener("close", failed, { once: true });
    return slot;
  }

  private scheduleIdle(slot: PooledWorker): void {
    clearTimeout(slot.idleTimer);
    if (slot.busy || !this.workers.has(slot)) return;
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = undefined;
      if (!slot.busy && this.workers.has(slot)) this.destroy(slot);
    }, this.idleMs);
    slot.idleTimer.unref?.();
  }

  private destroy(slot: PooledWorker): void {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
    if (!this.workers.delete(slot)) return;
    const pending = slot.current;
    slot.current = undefined;
    slot.busy = false;
    try { slot.worker.terminate(); } catch { /* Already terminated. */ }
    if (pending) pending.reject(new ProjectFileError("unavailable"));
    if (this.queue.length > 0) this.drain();
  }

  private drain(): void {
    while (this.queue.length > 0) {
      let slot: PooledWorker | undefined;
      for (const candidate of this.workers) {
        if (!candidate.busy) {
          slot = candidate;
          break;
        }
      }
      if (!slot) {
        if (this.workers.size >= this.maxWorkers) return;
        slot = this.spawn();
      }
      const next = this.queue.shift()!;
      clearTimeout(slot.idleTimer);
      slot.idleTimer = undefined;
      const id = this.nextId++;
      slot.busy = true;
      slot.current = { id, resolve: next.resolve, reject: next.reject };
      slot.worker.ref?.();
      try {
        slot.worker.postMessage({ id, job: next.job });
      } catch {
        this.destroy(slot);
      }
    }
  }
}

const pool = new FileWorkerPool();

export function fileWorkerPoolStats() {
  return pool.stats();
}

export function configureFileWorkerPool(options?: { maxWorkers?: number; idleMs?: number; shutdown?: boolean }): void {
  pool.configure(options);
}

function run(job: FileJob): Promise<FileJobSuccess> {
  return pool.run(job);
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
