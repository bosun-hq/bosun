import { ProtocolError } from "@bosun/protocol";
import type { Machine, ThreadSummary, UnifiedFileDiff, WorkspaceChange, WorkspaceChanges, WorkspaceFileDiff } from "../types.ts";
import { parseUnifiedDiffText } from "./diff-parser.ts";

/** Whether the machine can say what changed in the folder this thread works in. Older ones leave files in that must stay out. */
export function listsWorkspaceChanges(thread: ThreadSummary, machine: Machine | null | undefined): boolean {
  return Boolean(machine?.online && machine.supportsWorkspaceChanges) && !thread.location.machineRemoved;
}

function kindOf(status: string): UnifiedFileDiff["kind"] {
  if (status.includes("D")) return "delete";
  return status === "??" || status.includes("A") ? "add" : "update";
}

const invalid = () => new ProtocolError("invalid", "机器返回的文件改动无法识别");

/** Reads the answer to `git.status`. */
export function readWorkspaceChanges(result: unknown): WorkspaceChanges {
  const { entries, truncated } = (result ?? {}) as { entries?: unknown; truncated?: unknown };
  if (!Array.isArray(entries)) throw invalid();
  const byPath = new Map<string, WorkspaceChange>();
  for (const entry of entries as ({ status?: unknown; path?: unknown } | null)[]) {
    const { status, path } = entry ?? {};
    if (typeof status !== "string" || typeof path !== "string" || !path) throw invalid();
    // A file taken out of the index that is still there comes twice, as deleted and as new.
    byPath.set(path, { path, kind: byPath.has(path) ? "update" : kindOf(status) });
  }
  return { git: true, files: [...byPath.values()], truncated: truncated === true };
}

/** Reads the answer to `git.diff` for one file. */
export function readWorkspaceDiff(result: unknown, file: WorkspaceChange): WorkspaceFileDiff {
  const { diff, truncated } = (result ?? {}) as { diff?: unknown; truncated?: unknown };
  if (typeof diff !== "string") throw invalid();
  if (/^Binary files .* differ$/m.test(diff) && !/^@@ /m.test(diff)) {
    return { ...file, added: 0, removed: 0, lines: [], binary: true, truncated: false };
  }
  // The headers alone, as for a changed file mode, are no lines to show.
  const parsed = parseUnifiedDiffText(/^@@ /m.test(diff) ? diff : "", file.kind);
  return {
    ...file,
    added: parsed.added,
    removed: parsed.removed,
    lines: parsed.lines,
    binary: false,
    truncated: truncated === true || parsed.truncated,
  };
}
