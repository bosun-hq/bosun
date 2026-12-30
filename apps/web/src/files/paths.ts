import { inScratchFolder, type BosunDataSource, FileNode, ThreadSnapshot, ThreadSummary } from "@bosun/client-core";

/** Whether the files of the thread's project can be read here. */
export const canBrowseFiles = (source: BosunDataSource | undefined, { location }: ThreadSummary): boolean =>
  Boolean(source?.listFiles && source.readFile && location.projectId && location.workspaceMode !== "scratch" && !location.machineRemoved);

/** Whether a link of the thread can open a file that its agent wrote. A thread without a project has a folder of its own, which only its messages lead to: it is no project to look around in. */
export const canOpenLinkedFiles = (source: BosunDataSource | undefined, summary: ThreadSummary): boolean =>
  canBrowseFiles(source, summary) || Boolean(source?.readFile && isScratch(summary) && !summary.location.machineRemoved);

export const isScratch = ({ location }: ThreadSummary): boolean => location.workspaceMode === "scratch";

/** A path that a tool or a change recorded, from the project's folder. Nothing for a path outside of it. */
export function pathInProject(path: string, root: string): string | undefined {
  const base = root.replace(/\/+$/, "");
  const inside = base && path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path.replace(/^(?:\.\/)+/, "");
  if (!inside || /^(?:[\\/~]|[a-z]:)/i.test(inside)) return;
  return inside.split(/[\\/]/).some(part => part === ".." || part === ".git") ? undefined : inside;
}

/** The project file that a link of a message names: "src/a.ts#L12", "src/a.ts:12" or "/home/me/project/src/a.ts". */
export function linkedFile(href: string, root: string, folder = ""): { path: string; line?: number } | undefined {
  const url = href.startsWith("file:///") ? href.slice("file://".length) : href;
  if (!url || /^(?:\/\/|#)/.test(url) || url.includes("?")) return;
  // A colon and digits that belong to the name are written as %3A.
  const position = /(?:#L(\d+)(?:-L\d+)?|:(\d+)(?::\d+)?)$/.exec(url);
  const address = position ? url.slice(0, position.index) : url;
  if (!/[/.]/.test(address) || address.includes("#")) return;
  let written: string;
  try {
    written = decodeURIComponent(address);
  } catch {
    return;
  }
  // A machine names its folder for a thread without a project only by this word.
  const own = inScratchFolder(written);
  if (own !== undefined) {
    written = own;
    folder = "";
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(written) || written.startsWith("//")) return;
  let path: string | undefined = written;
  if (!written.startsWith("/")) {
    const parts: string[] = [];
    for (const part of `${folder}/${written}`.split("/")) {
      if (part === "..") {
        if (!parts.length) return;
        parts.pop();
      } else if (part && part !== ".") parts.push(part);
    }
    path = parts.join("/");
  }
  path = pathInProject(path, root);
  if (!path) return;
  const line = Number(position?.[1] ?? position?.[2]);
  return line ? { path, line } : { path };
}

/**
 * The name of an image in the folder where Antigravity keeps the files of a conversation, and nothing for a link to elsewhere.
 * A machine names that folder only by this word, and nothing in it can be read by its path: the thread has the images that it
 * took from there. The name is empty for anything in it that is no such file.
 */
export function drawnImage(href: string): string | undefined {
  const inside = /^(?:file:\/\/)?(?:\[|%5B)antigravity(?:\]|%5D)(?:\/(.*))?$/is.exec(href);
  if (!inside) return;
  try {
    return decodeURIComponent(/^[\w-]+\/([^/?#]+)$/.exec(inside[1] ?? "")?.[1] ?? "");
  } catch {
    return "";
  }
}

export type FileMark = "M" | "A";

/** The project files that the thread changed. A file that it added and edited later is still a new one. */
export function changedFiles({ items, summary }: Pick<ThreadSnapshot, "items" | "summary">): ReadonlyMap<string, FileMark> {
  const marks = new Map<string, FileMark>();
  const root = summary.location.path;
  for (const item of items) {
    if (item.kind !== "tool_run") continue;
    for (const { status, diff } of item.steps) {
      const from = status === "ok" && diff ? pathInProject(diff.path, root) : undefined;
      if (!diff || !from) continue;
      const mark = diff.kind === "add" ? "A" : marks.get(from) ?? "M";
      if (diff.kind === "delete" || diff.movedTo) marks.delete(from);
      const now = diff.movedTo ? pathInProject(diff.movedTo, root) : from;
      if (diff.kind !== "delete" && now) marks.set(now, mark);
    }
  }
  return marks;
}

export type TreeRow = { node: FileNode; depth: number };

const childrenOf = (node: Extract<FileNode, { kind: "directory" }>, subtrees: ReadonlyMap<string, FileNode[]>) => subtrees.get(node.path) ?? node.children;

/** The rows of the tree while the folders in `open` are open. */
export function visibleRows(nodes: readonly FileNode[], open: ReadonlySet<string>, subtrees: ReadonlyMap<string, FileNode[]>, depth = 0): TreeRow[] {
  return nodes.flatMap(node => [
    { node, depth },
    ...(node.kind === "directory" && open.has(node.path) ? visibleRows(childrenOf(node, subtrees), open, subtrees, depth + 1) : []),
  ]);
}

const MOST_MATCHES = 100;

/** The files whose path has `query` in it. `partial`: a folder was cut short, so there may be more. */
export function findFiles(nodes: readonly FileNode[], query: string, subtrees: ReadonlyMap<string, FileNode[]>): { paths: string[]; partial: boolean } {
  const needle = query.trim().toLowerCase();
  const paths: string[] = [];
  let partial = false;
  const visit = (list: readonly FileNode[]) => {
    for (const node of list) {
      if (node.kind === "directory") {
        if (node.truncated && !subtrees.has(node.path)) partial = true;
        visit(childrenOf(node, subtrees));
      } else if (node.path.toLowerCase().includes(needle)) paths.push(node.path);
      if (paths.length >= MOST_MATCHES) return;
    }
  };
  if (needle) visit(nodes);
  return { paths: paths.slice(0, MOST_MATCHES), partial };
}
