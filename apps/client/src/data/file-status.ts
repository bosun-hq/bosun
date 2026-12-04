import { diffRowFilePath } from "./diff-row-target";
import type { TimelineItem } from "./types";

/** The files tab's badge: M for a file the thread modified, A for one it added. */
export type FileStatus = "M" | "A";

/** Which sides of the thread's history the loaded timeline window does not reach (`store.hasOlder`, `store.hasNewer`). */
export type LoadedWindow = { older?: boolean; newer?: boolean };

/**
 * Which project files the thread changed, by project-relative path, from the `file_change` records already loaded.
 * Only finished changes count; a failed, interrupted or unfinished change says nothing about the file on disk. A deleted
 * file has no row in the tree, so it gets no badge. A moved file's old path loses its badge (the record has no
 * requestable new path, only its name). A file the thread added and later edited is still added. Changes recorded
 * without a path the files tab can request (a `target`, a cut-off path) are skipped.
 *
 * Limitation: this reads only the loaded window of the timeline, not the whole thread. With older records not loaded, a
 * file shown as modified may really have been added earlier, so only A is reported; with newer records not loaded, a
 * later delete or move could be missing, so nothing is reported.
 */
export function changedFileStatus(items: readonly TimelineItem[], root: string, window: LoadedWindow = {}): ReadonlyMap<string, FileStatus> {
  const result = new Map<string, FileStatus>();
  if (window.newer) return result;
  for (const item of items) {
    if (item.kind !== "worklog") continue;
    for (const row of item.files ?? []) {
      if (row.status !== "ok") continue;
      // A move has no previewPath (its destination is not recorded); `path` is the old name.
      const moved = row.moved && !row.truncated ? diffRowFilePath(row.path, root) : undefined;
      if (moved) {
        result.delete(moved);
        continue;
      }
      if (!row.previewPath) continue;
      const path = diffRowFilePath(row.previewPath, root);
      if (!path) continue;
      if (row.kind === "delete") result.delete(path);
      else if (row.kind === "add") result.set(path, "A");
      else if (!result.has(path)) result.set(path, "M");
    }
  }
  if (window.older) for (const [path, status] of result) if (status === "M") result.delete(path);
  return result;
}
