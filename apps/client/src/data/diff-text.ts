// A change's diff as unified-diff text, for 复制 diff. The signed patch is copied as recorded (so rename headers and
// `\ No newline at end of file` lines survive), with `---`/`+++` headers added only where the record's patch has none; a new
// file reads from /dev/null and a deleted one goes to it. Where the record has no patch text (a Codex addition is bare file
// content), the rows of the diff are written as a patch instead: hunk headers rebuilt from their own line numbers, never
// padded. A snippet's rows carry no file positions, so they keep the bare `@@` marker the runtime wrote.
import type { DiffLine, TokenizedDiff } from "./types";

const sign = (line: DiffLine) => line.type === "add" ? "+" : line.type === "del" ? "-" : " ";

function hunks(lines: readonly DiffLine[]): DiffLine[][] {
  const result: DiffLine[][] = [];
  let oldNext: number | undefined;
  let newNext: number | undefined;
  for (const line of lines) {
    const joins = (line.oldLine === undefined || oldNext === undefined || line.oldLine === oldNext) &&
      (line.newLine === undefined || newNext === undefined || line.newLine === newNext);
    if (!result.length || !joins) result.push([]);
    result.at(-1)!.push(line);
    if (line.oldLine !== undefined) oldNext = line.oldLine + 1;
    if (line.newLine !== undefined) newNext = line.newLine + 1;
  }
  return result;
}

export type PatchSource = {
  /** The row's own path, and what the change does to the file. */
  path: string;
  kind: "add" | "update" | "delete";
  /** The diff's rows, and the signed patch text they came from. */
  diff: TokenizedDiff;
  patch?: string;
};

function headers(source: PatchSource, newName: string): string[] {
  return [source.kind === "add" ? "--- /dev/null" : `--- a/${source.path}`, source.kind === "delete" ? "+++ /dev/null" : `+++ b/${newName}`];
}

export function patchText(source: PatchSource): string {
  const { diff, patch } = source;
  const file = diff.file ?? source.path;
  const newName = file.includes(" → ") ? file.split(" → ")[1]! : file;
  if (patch !== undefined && /^@@/m.test(patch)) {
    const text = /^--- /.test(patch) ? patch : `${headers(source, newName).join("\n")}\n${patch}`;
    return text.endsWith("\n") ? text : `${text}\n`;
  }
  const out = headers(source, newName);
  if (diff.snippet) {
    out.push("@@");
    for (const line of diff.lines) out.push(`${sign(line)}${line.text ?? ""}`);
    return out.join("\n") + "\n";
  }
  let oldBefore = 0;
  let newBefore = 0;
  for (const hunk of hunks(diff.lines)) {
    const oldLines = hunk.filter(line => line.type !== "add");
    const newLines = hunk.filter(line => line.type !== "del");
    // A hunk with no old (or new) rows starts after the last row before it, as git writes `-N,0`.
    const oldStart = oldLines[0]?.oldLine ?? oldBefore;
    const newStart = newLines[0]?.newLine ?? newBefore;
    out.push(`@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`);
    for (const line of hunk) out.push(`${sign(line)}${line.text ?? line.spans?.map(span => span.text).join("") ?? ""}`);
    oldBefore = oldLines.at(-1)?.oldLine ?? oldBefore;
    newBefore = newLines.at(-1)?.newLine ?? newBefore;
  }
  return out.join("\n") + "\n";
}
