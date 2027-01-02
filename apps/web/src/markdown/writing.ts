// The end of a reply that is still being written. Markdown shows a mark as it stands until its other half arrives, so the last
// line gets that half ahead of time, and a mark with nothing after it yet is left out. The finished text is never changed.
import { openFence } from "./fences.ts";
import { isDelimiterRow, splitRow } from "./spec.ts";

const isRow = (line: string) => /^ {0,3}\|/.test(line);

/** The first lines of a table say nothing until the line below the header is complete. */
function withoutTableStart(lines: string[]): string[] {
  // The line after a row can still become the next one.
  const end = lines.at(-1) === "" ? lines.length - 1 : lines.length;
  let from = end;
  while (from > 0 && isRow(lines[from - 1]!)) from--;
  const [head, rule, ...rows] = lines.slice(from, end);
  if (head === undefined || rows.length > 0) return lines;
  if (rule === undefined) return lines.slice(0, from);
  const complete = isDelimiterRow(rule) && splitRow(rule).length === splitRow(head).length;
  return complete || !/^[\s|:-]*$/.test(rule) ? lines : lines.slice(0, from);
}

/** Marks that open a block, or halves of them, without any text yet. One right below text would turn it into a heading. */
const BARE_MARK = /^[\s>]*(?:#{1,6}|[-+=*_~]+|`{1,2}|[-*+]\s+\[[ xX]?\]?)\s*$/;

const count = (text: string, mark: string) => text.split(mark).length - 1;

function closeLine(line: string): string {
  if (BARE_MARK.test(line)) return "";
  // Code is read first, because marks inside it mean nothing.
  let head = "";
  let rest = line;
  for (let code = /(?<!\\)(`+)(?!`)/.exec(rest); code; code = /(?<!\\)(`+)(?!`)/.exec(rest)) {
    const ticks = code[1]!;
    const start = code.index + ticks.length;
    const length = rest.slice(start).search(new RegExp(`(?<!\`)${ticks}(?!\`)`));
    if (length < 0) {
      const body = rest.slice(start).replace(/`+$/, "");
      const before = rest.slice(0, code.index);
      return closeMarks(head + before, body.trim() ? `${ticks}${body}${ticks}` : "");
    }
    const end = start + length + ticks.length;
    head += rest.slice(0, end);
    rest = rest.slice(end);
  }
  return closeMarks(line, "");
}

/** Where the last line stops inside an image (`mark` is "![") or a link, and the end of its label if that is there already. */
function openTarget(text: string, mark: "![" | "["): { from: number; label?: number } | undefined {
  const lastClose = text.lastIndexOf(")");
  let from = -1;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "]") {
      if (from >= 0 && text[i + 1] === "(" && i + 1 > lastClose) return { from, label: i };
      from = -1;
    } else if (char === "`" && mark === "[") from = -1;
    else if (from < 0 && text.startsWith(mark, i) && text[i - 1] !== "\\") from = i;
  }
  return from < 0 ? undefined : { from };
}

/** `text` without the image or the target of the link that it stops in. */
function withoutOpenTarget(text: string): string {
  const image = openTarget(text, "![");
  if (image) text = text.slice(0, image.from);
  let link = openTarget(text, "[");
  if (link?.label !== undefined) {
    text = text.slice(0, link.from) + text.slice(link.from + 1, link.label);
    link = openTarget(text, "[");
  }
  return link && link.label === undefined ? text.slice(0, link.from) + text.slice(link.from + 1) : text;
}

/** `line` with its open emphasis and link closed. `code` stands at its end. */
function closeMarks(line: string, code: string): string {
  let text = line;
  if (!code) {
    text = withoutOpenTarget(text.replace(/(?<![\w\\$])\$$/, ""));
  }
  const bare = text.replace(/(`+)[^`]+\1/g, found => " ".repeat(found.length)).replace(/\\./g, "  ");
  const strong = count(bare, "**") % 2 === 1;
  const singles = bare.replace(/\*\*/g, "").replace(/^[\s>]*\*\s/, "");
  let close = "";
  if (strong) {
    const at = bare.lastIndexOf("**");
    if (!code && !bare.slice(at + 2).replace(/\*/g, "").trim()) return closeMarks(text.slice(0, at).trimEnd(), "");
    // The first half of the closing mark is there already.
    if (!code) text = text.replace(/(?<=[^*\s])\*$/, "").trimEnd();
    close = "**";
  } else if (count(singles, "*") % 2 === 1 && /(?:^|[^\w*])\*(?:[^\s*][^*]*)?$/.test(singles)) {
    if (!code && text.endsWith("*")) return text.slice(0, -1).trimEnd();
    if (!code) text = text.trimEnd();
    close = "*";
  }
  if (count(bare, "~~") % 2 === 1) {
    if (!code && text.endsWith("~~")) return text.slice(0, -2).trimEnd();
    if (!code) text = text.replace(/(?<=[^~\s])~$/, "").trimEnd();
    close = `~~${close}`;
  }
  return text + code + close;
}

/** The text of a reply so far, with the marks of its last line closed. */
export function closeOpenMarks(text: string): string {
  if (openFence(text)) return text;
  const lines = withoutTableStart(text.split("\n"));
  if (lines.length === 0) return "";
  lines[lines.length - 1] = closeLine(lines[lines.length - 1]!);
  return lines.join("\n");
}
