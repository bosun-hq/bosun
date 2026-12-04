import { join, resolve, sep } from "node:path";
import { bosunHome, userHome } from "../config.ts";
import type { DirectoryProbe } from "../terminal/cwd.ts";
import type { PathCheck } from "./validate.ts";

export type FolderProbeDelay = "busy" | "folder_access";
export type FolderMarker = { directory: string; marker: string; expected: string; registeredRoot?: string };
export type MarkerProbe = boolean | "folder_access";
export type FolderProbeJob =
  | { kind: "directory"; path: string }
  | ({ kind: "marker" } & FolderMarker)
  | { kind: "canonical-path" | "empty-directory"; path: string }
  | { kind: "project-path"; path: string; home: string; state: string };
type FolderProbeResult = DirectoryProbe | MarkerProbe | PathCheck | string | null;

// Bun 1.4.3's WorkPool uses this CPU count and honors the two overrides in this order.
const poolSize = [process.env.UV_THREADPOOL_SIZE, process.env.GOMAXPROCS]
  .map(value => /^\+?\d+$/.test(value?.trim() ?? "") ? Number(value) : NaN)
  .find(size => size >= 2 && size <= 0xffff) ?? navigator.hardwareConcurrency;
// State and ordinary paths use the shared pool and always leave at least one thread free.
const MAX_SHARED = Math.min(2, Math.max(2, poolSize) - 1);
// A protected root can block indefinitely, so it uses a dedicated Worker instead.
const MAX_PROTECTED = Math.min(4, Math.max(1, poolSize - 3));
const MAX_WAITING = 128;
const TIMEOUT = 2_000;
const active = new Set<string>();
const waiting: { root: string; start: () => void }[] = [];

/** Derive the access boundary from a canonical path, without asking the filesystem. */
export function folderProbeRoot(path: string, home = userHome(), state = bosunHome()): string {
  path = resolve(path).toLowerCase();
  const within = (root: string) => path === root || path.startsWith(root + sep);
  if (within(resolve(state).toLowerCase())) return "state";
  for (const name of ["Desktop", "Documents", "Downloads", "Library/Mobile Documents"]) {
    const root = resolve(join(home, name)).toLowerCase();
    if (within(root)) return root;
  }
  const volume = /^\/volumes\/[^/]+/.exec(path);
  return volume?.[0] ?? "other";
}

export const protectedFolderRoot = (root: string) => root.startsWith(sep);

function canStart(root: string): boolean {
  if (active.has(root)) return false;
  const protectedCount = [...active].filter(protectedFolderRoot).length;
  return protectedFolderRoot(root) ? protectedCount < MAX_PROTECTED : active.size - protectedCount < MAX_SHARED;
}

export function runFolderProbeWorker(job: Extract<FolderProbeJob, { kind: "directory" }>): Promise<DirectoryProbe>;
export function runFolderProbeWorker(job: Extract<FolderProbeJob, { kind: "marker" }>): Promise<MarkerProbe>;
export function runFolderProbeWorker(job: { kind: "project-path"; path: string; home: string; state: string }): Promise<PathCheck>;
export function runFolderProbeWorker(job: { kind: "canonical-path"; path: string }): Promise<string | null>;
export function runFolderProbeWorker(job: { kind: "empty-directory"; path: string }): Promise<boolean | null>;
export async function runFolderProbeWorker(job: FolderProbeJob): Promise<FolderProbeResult> {
  const entry = import.meta.dir.startsWith("/$bunfs/") ? "./projects/folder-worker.js" : "./folder-worker.ts";
  const worker = new Worker(new URL(entry, import.meta.url), { ref: false });
  try {
    return await new Promise((resolve, reject) => {
      worker.addEventListener("message", ({ data }: MessageEvent<FolderProbeResult>) => resolve(data), { once: true });
      const failed = () => reject(new Error("Folder probe worker unavailable"));
      worker.addEventListener("error", failed, { once: true });
      worker.addEventListener("close", failed, { once: true });
      worker.postMessage(job);
    });
  } finally {
    worker.terminate();
  }
}

export function scheduleFolderProbe<T>(pending: Map<string, Promise<T | FolderProbeDelay>>, path: string, root: string,
  inspect: () => Promise<T>): Promise<T | FolderProbeDelay> {
  const existing = pending.get(path);
  if (existing) return existing;
  if (waiting.length >= MAX_WAITING && !canStart(root)) return Promise.resolve("busy");

  const attempt = Promise.withResolvers<T | FolderProbeDelay>();
  let openDeadline: ReturnType<typeof setTimeout>;
  const finish = () => {
    clearTimeout(openDeadline);
    pending.delete(path);
    active.delete(root);
    const next = waiting.findIndex(item => canStart(item.root));
    if (next !== -1) waiting.splice(next, 1)[0]!.start();
  };
  const entry = { root, start: () => {
    clearTimeout(waitDeadline);
    active.add(root);
    // The caller can time out while TCC still holds the actual open. Keep the slot until it returns.
    openDeadline = setTimeout(() => attempt.resolve("folder_access"), TIMEOUT);
    void inspect().then(result => { finish(); attempt.resolve(result); },
      error => { finish(); attempt.reject(error); });
  } };
  const waitDeadline = setTimeout(() => {
    waiting.splice(waiting.indexOf(entry), 1);
    pending.delete(path);
    attempt.resolve("busy");
  }, TIMEOUT);
  pending.set(path, attempt.promise);
  if (canStart(root)) entry.start();
  else waiting.push(entry);
  return attempt.promise;
}
