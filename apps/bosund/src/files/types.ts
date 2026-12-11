import type { DirectoryIdentity } from "../terminal/cwd.ts";
export type ProjectTree = { entries: TreeEntry[]; truncated: boolean };
export type TreeEntry =
  | { name: string; kind: "file" }
  | { name: string; kind: "directory"; children: TreeEntry[]; truncated: boolean };

export type FilePreview =
  | { kind: "text"; text: string; truncated: boolean }
  | { kind: "binary"; truncated: boolean };

export type ProjectFileErrorCode = "invalid_path" | "denied" | "not_found" | "too_large" | "unavailable";

export class ProjectFileError extends Error {
  constructor(readonly code: ProjectFileErrorCode) {
    super(code);
  }
}

// These messages are local to the daemon's worker thread. They are never used by the relay.
export type FileJob = {
  root: string; path: string; operation: "tree" | "open";
  /** The identity the root must still have when it is opened (§5.11). */
  identity?: DirectoryIdentity;
};
export type OpenFile = { fd: number; size: number };
export type FileJobResult = { tree: ProjectTree } | { file: OpenFile } | { error: ProjectFileErrorCode };
