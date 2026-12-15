import { canonicalBytes } from "@bosun/crypto";
import { closeSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { constants as os } from "node:os";
import { entries, FileLookupError, openBelow, openProjectRoot, regularFileSize } from "./descriptor.ts";
import { deniedProjectComponent, validProjectComponent, validProjectPath } from "./path-policy.ts";
import { ProjectFileError, type FileJob, type FileJobResult, type ProjectTree, type TreeEntry } from "./types.ts";

const TREE_DEPTH = 16;
const TREE_ENTRIES = 2_000;
const TREE_BYTES = 4 * 1024 * 1024;

function errorCode(error: unknown): ProjectFileError["code"] {
  if (error instanceof ProjectFileError) return error.code;
  if (error instanceof FileLookupError) {
    if (error.errno === os.errno.ENOENT) return "not_found";
    if ([os.errno.ELOOP, os.errno.ENOTDIR, os.errno.EACCES, os.errno.EPERM].includes(error.errno)) return "denied";
  } else if (error && typeof error === "object" && "code" in error) {
    if (error.code === "ENOENT") return "not_found";
    if (["ELOOP", "ENOTDIR", "EACCES", "EPERM"].includes(String(error.code))) return "denied";
  }
  return "unavailable";
}

function canonicalParts(root: string, path: string): string[] {
  const target = relative(root, realpathSync(resolve(root, path)));
  if (isAbsolute(target) || target === ".." || target.startsWith(".." + sep)) throw new ProjectFileError("denied");
  return target ? target.split(sep) : [];
}

function listTree(root: number, parts: string[]): ProjectTree {
  const start = { children: [] as TreeEntry[], truncated: false };
  let truncated = false;
  let remaining = TREE_ENTRIES;
  let bytes = 2; // Canonical JSON array brackets.
  const queue = [{ parts, branch: start, depth: 0 }];
  for (const node of queue) {
    if (remaining === 0) {
      node.branch.truncated = true;
      truncated = true;
      continue;
    }
    let fd: number;
    try {
      fd = openBelow(root, node.parts, true);
    } catch (error) {
      if (node.depth === 0 || !["denied", "not_found"].includes(errorCode(error))) throw error;
      node.branch.truncated = true;
      truncated = true;
      continue;
    }
    try {
      for (const { name, kind } of entries(fd)) {
        if (name === null || !validProjectComponent(name)) {
          node.branch.truncated = true;
          truncated = true;
          continue;
        }
        if (!kind || name === "node_modules" || deniedProjectComponent(name)) continue;
        if (remaining === 0 || node.depth === TREE_DEPTH) {
          node.branch.truncated = true;
          truncated = true;
          break;
        }
        remaining--;
        const child: TreeEntry = kind === "file"
          ? { name, kind }
          : { name, kind, children: [], truncated: false };
        // A directory becoming truncated shortens its canonical representation by one byte.
        const cost = canonicalBytes(child).length + (node.branch.children.length ? 1 : 0);
        if (bytes + cost > TREE_BYTES) {
          node.branch.truncated = true;
          truncated = true;
          continue;
        }
        bytes += cost;
        node.branch.children.push(child);
        if (child.kind === "directory") queue.push({ parts: [...node.parts, name], branch: child, depth: node.depth + 1 });
      }
      node.branch.children.sort((a, b) => a.kind === b.kind
        ? Buffer.compare(Buffer.from(a.name), Buffer.from(b.name))
        : a.kind === "directory" ? -1 : 1);
    } finally {
      closeSync(fd);
    }
  }
  return { entries: start.children, truncated };
}

function run({ root, path, operation, identity }: FileJob): FileJobResult {
  let rootFd: number | undefined;
  let fileFd: number | undefined;
  try {
    if (!validProjectPath(path, operation === "tree")) {
      throw new ProjectFileError("invalid_path");
    }
    if (path.split("/").some(deniedProjectComponent) || !isAbsolute(root) || resolve(root) !== root || root.includes("\0")) {
      throw new ProjectFileError("denied");
    }
    rootFd = openProjectRoot(root, identity);
    const parts = canonicalParts(root, path);
    if (parts.some(deniedProjectComponent)) throw new ProjectFileError("denied");
    if (operation === "tree") return { tree: listTree(rootFd, parts) };
    fileFd = openBelow(rootFd, parts, false);
    const file = { fd: fileFd, size: regularFileSize(fileFd) };
    fileFd = undefined;
    return { file };
  } catch (error) {
    return { error: errorCode(error) };
  } finally {
    if (fileFd !== undefined) closeSync(fileFd);
    if (rootFd !== undefined) closeSync(rootFd);
  }
}

type WorkerRequest = FileJob | { id: number; job: FileJob };

self.addEventListener("message", ({ data }: MessageEvent<WorkerRequest>) => {
  const wrapped = "job" in data;
  const result = run(wrapped ? data.job : data);
  try {
    self.postMessage(wrapped ? { id: data.id, result } : result);
  } catch (error) {
    if ("file" in result) closeSync(result.file.fd);
    throw error;
  }
});
