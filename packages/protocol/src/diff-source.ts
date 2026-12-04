import { parsePatch, type StructuredPatch } from "diff";
import type { DiffFile, DiffHunk, DiffRow, DiffTokens } from "./tokens.ts";

export interface DiffSide { name: string; text: string }

/** Number of lines before this hunk on one side of a unified diff. */
export const hunkOffset = ([start, count]: [number, number]) => start - (count ? 1 : 0);

function fileType(oldName: string | null, newName: string | null, hunks: number): DiffFile["type"] {
  if (oldName === null) return "new";
  if (newName === null) return "deleted";
  if (oldName === newName) return "change";
  return hunks > 0 ? "rename-changed" : "rename-pure";
}

function fileMatches(file: DiffFile, oldName: string | null, newName: string | null): boolean {
  const type = fileType(oldName, newName, file.hunks.length);
  const prevName = type === "rename-changed" || type === "rename-pure" ? oldName : undefined;
  return file.name === (newName ?? oldName) && file.prevName === prevName && file.type === type;
}

function patchName(name: string, git: boolean): string | null {
  return name === "/dev/null" ? null : git ? name.replace(/^[ab]\//, "") : name;
}

/** Pierre may interleave additions and deletions to improve pairing. The two sides
 * must still match exactly, and changes may never cross a context row. */
function groupedRows(rows: Iterable<readonly [DiffRow[0], string]>) {
  const result: [string[], string[], string | null][] = [];
  let oldLines: string[] = [], newLines: string[] = [];
  for (const [type, text] of rows) {
    if (type === "c") {
      result.push([oldLines, newLines, text]);
      oldLines = [];
      newLines = [];
    } else (type === "-" ? oldLines : newLines).push(text);
  }
  result.push([oldLines, newLines, null]);
  return JSON.stringify(result);
}

function patchHunkMatches(hunk: DiffHunk, raw: StructuredPatch["hunks"][number], context: string | undefined): boolean {
  if (hunk.old[0] !== raw.oldStart - (raw.oldLines === 0 ? 1 : 0) || hunk.old[1] !== raw.oldLines
    || hunk.new[0] !== raw.newStart - (raw.newLines === 0 ? 1 : 0) || hunk.new[1] !== raw.newLines
    || hunk.context !== context) return false;

  const rows: [DiffRow[0], string][] = [];
  let noOldEol = false, noNewEol = false;
  for (const line of raw.lines) {
    if (line === "\\ No newline at end of file") {
      const type = rows.at(-1)?.[0];
      if (!type) return false;
      if (type !== "+") noOldEol = true;
      if (type !== "-") noNewEol = true;
    } else if (line === "" || line[0] === " " || line[0] === "+" || line[0] === "-") {
      rows.push([line[0] === "+" || line[0] === "-" ? line[0] : "c", line.slice(1)]);
    } else return false;
  }
  return Boolean(hunk.noEol?.old) === noOldEol && Boolean(hunk.noEol?.new) === noNewEol
    && groupedRows(rows) === groupedRows(hunk.rows.map(([type, text]) => [type, text]));
}

/** Patch metadata independent of syntax colouring, used on both sides of the wire. */
export function preparePatchSource(patch: string) {
  // jsdiff preserves line and hunk boundaries and decodes Git's quoted paths.
  const normalized = patch.replace(/\r\n/g, "\n");
  const contexts = [...normalized.matchAll(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@([^\n]*)$/gm)].map(m => m[1]?.trim() || undefined);
  let parsed: StructuredPatch[];
  try {
    parsed = parsePatch(normalized);
  } catch {
    return undefined;
  }
  const files: { oldName: string | null; newName: string | null; hunks: StructuredPatch["hunks"]; start: number }[] = [];
  let hunkCount = 0;
  for (const raw of parsed) {
    if (raw.oldFileName === undefined && raw.newFileName === undefined && raw.hunks.length === 0) continue;
    if (raw.isBinary || !raw.oldFileName || !raw.newFileName) return undefined;
    const git = raw.isGit === true;
    const oldName = raw.isCreate ? null : patchName(raw.oldFileName, git);
    const newName = raw.isDelete ? null : patchName(raw.newFileName, git);
    if (!oldName && !newName) return undefined;
    const start = hunkCount;
    hunkCount += raw.hunks.length;
    files.push({ oldName, newName, hunks: raw.hunks, start });
  }
  if (files.length === 0 || hunkCount !== contexts.length) return undefined;

  return {
    fileTypes: files.map(file => fileType(file.oldName, file.newName, file.hunks.length)),
    matches(tokens: DiffTokens) {
      return tokens.files.length === files.length && files.every((raw, i) => {
        const file = tokens.files[i];
        return file && fileMatches(file, raw.oldName, raw.newName) && file.hunks.length === raw.hunks.length
          && raw.hunks.every((hunk, j) => patchHunkMatches(file.hunks[j]!, hunk, contexts[raw.start + j]));
      });
    },
  };
}

function fileLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

/** Verify both sides and every omitted gap without recomputing the diff. */
export function fileDiffStructureMatches(tokens: DiffTokens, before: DiffSide | null, after: DiffSide | null): boolean {
  const file = tokens.files[0];
  if ((!before && !after) || tokens.files.length !== 1 || !file
    || !fileMatches(file, before?.name ?? null, after?.name ?? null)) return false;
  const oldLines = fileLines(before?.text ?? "");
  const newLines = fileLines(after?.text ?? "");
  const oldHasMissingEol = oldLines.length > 0 && !before?.text.endsWith("\n");
  const newHasMissingEol = newLines.length > 0 && !after?.text.endsWith("\n");
  let oldAt = 0, newAt = 0;
  for (const hunk of file.hunks) {
    const oldStart = hunkOffset(hunk.old);
    const newStart = hunkOffset(hunk.new);
    const skipped = oldStart - oldAt;
    if (hunk.context !== undefined || skipped < 0 || skipped !== newStart - newAt
      || oldStart > oldLines.length || newStart > newLines.length) return false;
    while (oldAt < oldStart) if (oldLines[oldAt++] !== newLines[newAt++]) return false;
    for (const [type, text] of hunk.rows) {
      if (type !== "+" && oldLines[oldAt++] !== text) return false;
      if (type !== "-" && newLines[newAt++] !== text) return false;
    }
    if (Boolean(hunk.noEol?.old) !== (hunk.old[1] > 0 && oldAt === oldLines.length && oldHasMissingEol)
      || Boolean(hunk.noEol?.new) !== (hunk.new[1] > 0 && newAt === newLines.length && newHasMissingEol)) return false;
  }
  const tail = oldLines.length - oldAt;
  if (tail !== newLines.length - newAt || (tail > 0 && oldHasMissingEol !== newHasMissingEol)) return false;
  while (oldAt < oldLines.length) if (oldLines[oldAt++] !== newLines[newAt++]) return false;
  return true;
}
