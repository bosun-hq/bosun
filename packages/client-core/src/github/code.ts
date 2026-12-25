// Pure rules of the PR panel's 代码 view (Desktop-PR-Issue figures 3 and 4): the file rows, which file is selected, what a
// file's diff row says (a patch, binary, too large, not read yet), the rows of a unified patch and their split alignment, and
// the syntax spans. No UI imports. Data is what §5.6.2 returns: `files` rows and `diff` rows (a complete unified patch of at
// most 64 KiB per file, or no patch), nothing here invents content. Patch text is only ever drawn as text.
import type { GitHubDiff, GitHubFile, GitHubTarget } from "@bosun/protocol";
import { githubUrl, type SectionView } from "./panel.ts";

export type CodeMode = "unified" | "split";

/** A view at least this wide (the panel dragged out, or the PR in a tab of its own) keeps the file list beside a side-by-side diff:
 * each side then has about 300 pt. Narrower, the list steps aside for 分栏 (the board's figure 4 has none). */
export const SPLIT_KEEPS_LIST_WIDTH = 900;
export const listAfterMode = (mode: CodeMode, width: number): boolean => mode === "unified" || width >= SPLIT_KEEPS_LIST_WIDTH;

// ---------------------------------------------------------------- files

export type FileKind = "added" | "removed" | "modified" | "renamed" | "copied" | "other";
export const FILE_KIND_LABEL: Record<FileKind, string> = {
  added: "新增", removed: "删除", modified: "修改", renamed: "重命名", copied: "复制", other: "变更",
};

/** GitHub's file status (`added`, `removed`, `modified`, `renamed`, `copied`, `changed`, `unchanged`). Unknown text is `other`. */
export function fileKind(status: string): FileKind {
  switch (status.toLowerCase()) {
    case "added": return "added";
    case "removed": return "removed";
    case "modified": return "modified";
    case "renamed": return "renamed";
    case "copied": return "copied";
    default: return "other";
  }
}

export function pathParts(path: string): { dir: string; name: string } {
  const cut = path.lastIndexOf("/");
  return cut < 0 ? { dir: "", name: path } : { dir: path.slice(0, cut + 1), name: path.slice(cut + 1) };
}

export type FileRow = {
  path: string;
  /** Directory (with the trailing slash) and file name: the board draws the directory in the description colour. */
  dir: string;
  name: string;
  previousPath: string | null;
  kind: FileKind;
  additions: number;
  deletions: number;
  /** What a screen reader says: the path, what happened, and the counts. */
  label: string;
};

export function fileRow(file: GitHubFile): FileRow {
  const { dir, name } = pathParts(file.path);
  const kind = fileKind(file.status);
  const from = file.previousPath && file.previousPath !== file.path ? file.previousPath : null;
  const what = from && (kind === "renamed" || kind === "copied") ? `${FILE_KIND_LABEL[kind]}自 ${from}` : FILE_KIND_LABEL[kind];
  return {
    path: file.path, dir, name, previousPath: from, kind, additions: file.additions, deletions: file.deletions,
    label: `${file.path}，${what}，新增 ${file.additions} 行，删除 ${file.deletions} 行`,
  };
}

/** The rows the filter keeps (a case-insensitive substring of the path or the path it came from), in the order received. */
export function fileRows(files: readonly GitHubFile[], filter: string): FileRow[] {
  const needle = filter.trim().toLowerCase();
  return files
    .filter((file) => !needle || file.path.toLowerCase().includes(needle) || (file.previousPath?.toLowerCase().includes(needle) ?? false))
    .map(fileRow);
}

/** The file the view shows: the remembered one if it is still a file of this PR, else the first. Null with no files. */
export function selectedPath(files: readonly Pick<GitHubFile, "path">[], remembered: string | null): string | null {
  if (remembered !== null && files.some((file) => file.path === remembered)) return remembered;
  return files[0]?.path ?? null;
}

/** The file `delta` rows from `selected` among the visible rows, stopping at the ends. Null when there is nothing to move to. */
export function stepFile(rows: readonly Pick<FileRow, "path">[], selected: string | null, delta: number): string | null {
  if (!rows.length) return null;
  const at = rows.findIndex((row) => row.path === selected);
  const next = at < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, at + delta));
  return rows[next]!.path;
}

export const filesUrl = (target: GitHubTarget): string => `${githubUrl(target)}/files`;

// ---------------------------------------------------------------- what the diff pane says

/** The panel's reading of one file's diff: a patch to draw, or why there is none. */
export type CodeBody =
  | { kind: "loading" }
  | { kind: "error" }
  /** The machine cannot be read now and this part was never cached. */
  | { kind: "uncached" }
  | { kind: "patch"; patch: string }
  /** A complete patch with no hunk: a rename or a mode change. */
  | { kind: "empty"; renamed: boolean }
  | { kind: "binary" }
  /** The patch is over the 64 KiB bound, or the bounded capture left this file's row out. */
  | { kind: "too_large" }
  | { kind: "unavailable" };

export type BodyInput = {
  entry: GitHubDiff | undefined;
  file: Pick<FileRow, "kind"> | undefined;
  diff: Pick<SectionView<"diff">, "loaded" | "stale" | "loading" | "more" | "truncated" | "error">;
  /** The panel can read pages now (a ready overview). */
  canRead: boolean;
  refreshing: boolean;
};

export function codeBody(input: BodyInput): CodeBody {
  const { entry, diff } = input;
  // Rows of the previous snapshot (a refresh is on its way) may be of another head: they are not drawn under the new file list.
  if (entry && !diff.stale) {
    switch (entry.state) {
      case "binary": return { kind: "binary" };
      case "too_large": return { kind: "too_large" };
      case "unavailable": return { kind: "unavailable" };
      case "complete":
        if (entry.patch === null) return { kind: "unavailable" };
        if (!/^@@ /m.test(entry.patch)) return { kind: "empty", renamed: input.file?.kind === "renamed" };
        return { kind: "patch", patch: entry.patch };
    }
  }
  if (diff.error) return { kind: "error" };
  if (diff.more || diff.loading || diff.stale) return { kind: "loading" };
  if (diff.loaded) return diff.truncated ? { kind: "too_large" } : { kind: "unavailable" };
  return input.canRead || input.refreshing ? { kind: "loading" } : { kind: "uncached" };
}

/** What the view asks the panel for so the selected file's diff row turns up: the first page, then each next one. The rows come
 * in the files' order, 25 to a page, so a file far down the list takes a few pages. */
export function diffStep(
  diff: Pick<SectionView<"diff">, "loaded" | "stale" | "loading" | "more" | "error">, found: boolean, canRead: boolean,
): "show" | "more" | null {
  if (!canRead || diff.loading || diff.error) return null;
  if (!diff.loaded || diff.stale) return "show";
  if (found) return null;
  return diff.more ? "more" : null;
}

export const BODY_COPY = {
  binary: "二进制文件，不显示差异",
  too_large: "补丁过大，在 GitHub 查看",
  unavailable: "这个文件没有可显示的差异",
  empty: "没有内容变化",
  emptyRenamed: "仅重命名，内容没有变化",
  uncached: "现在读不到，也没有缓存这部分",
  capped: "只显示前面的部分",
} as const;

/** `too_large` is itself the link (the whole line); `unavailable` offers it after the text. */
export const bodyHasLink = (body: CodeBody): boolean => body.kind === "unavailable";
