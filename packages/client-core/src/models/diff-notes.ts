import type { DiffLine, UnifiedFileDiff } from "../types.ts";

/** What a person wrote about some lines of a diff. It keeps the lines, because the file changes further. */
export interface DiffNote {
  id: string;
  path: string;
  /** Where the lines start in the diff they were picked from. */
  at: number;
  lines: DiffLine[];
  text: string;
}

const MAX_QUOTED_LINES = 60;

const sameLine = (a: DiffLine | undefined, b: DiffLine): boolean =>
  a !== undefined && a.type === b.type && a.text === b.text && a.oldLine === b.oldLine && a.newLine === b.newLine;

/** Where a note belongs in a diff. -1 when the diff does not show its lines. */
export function locateDiffNote(diff: UnifiedFileDiff, note: DiffNote): number {
  if (diff.path !== note.path || note.lines.length === 0) return -1;
  const fits = (at: number) => note.lines.every((line, i) => sameLine(diff.lines[at + i], line));
  if (fits(note.at)) return note.at;
  // Without line numbers, equal text elsewhere can be another place.
  const [first] = note.lines;
  if (first!.oldLine === undefined && first!.newLine === undefined) return -1;
  return diff.lines.findIndex((_, at) => fits(at));
}

/** The line numbers in the new file, or in the old one when only removed lines are picked. */
export function diffNoteLines(note: Pick<DiffNote, "lines">): { old: boolean; range: string } | null {
  const pick = (side: "oldLine" | "newLine") => note.lines.flatMap(line => line[side] ?? []);
  const fresh = pick("newLine");
  const numbers = fresh.length > 0 ? fresh : pick("oldLine");
  if (numbers.length === 0) return null;
  const [from, to] = [numbers[0]!, numbers[numbers.length - 1]!];
  return { old: fresh.length === 0, range: from === to ? `${from}` : `${from}–${to}` };
}

function noteMarkdown(note: DiffNote): string {
  const at = diffNoteLines(note);
  const quoted = note.lines
    .slice(0, MAX_QUOTED_LINES)
    .map(({ type, text }) => `${type === "add" ? "+" : type === "del" ? "-" : " "}${text}`);
  const left = note.lines.length - quoted.length;
  // Longer than any run of backticks in the code, so the code cannot end the block.
  const fence = "`".repeat(Math.max(2, ...quoted.flatMap(line => line.match(/`+/g) ?? []).map(run => run.length)) + 1);
  return [
    `批注 \`${note.path}\`${at ? ` ${at.old ? "旧文件" : ""}第 ${at.range} 行` : ""}`,
    [`${fence}diff`, ...quoted, fence].join("\n"),
    ...(left > 0 ? [`（还有 ${left} 行没有引用）`] : []),
    note.text.trim(),
  ].join("\n\n");
}

/** A message with the notes as text, so that every machine and every agent can read it. */
export function withDiffNotes(text: string, notes: readonly DiffNote[]): string {
  return [text.trim(), ...notes.map(noteMarkdown)].filter(Boolean).join("\n\n");
}
