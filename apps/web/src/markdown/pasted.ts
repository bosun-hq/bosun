// What a person types is often code pasted without a fence. Markdown reads it as prose: it drops the indentation, takes the
// backticks for inline code and joins the rest. This pass fences the lines that are plainly code and keeps the indentation of
// the other lines. It is only for showing a message: what was sent, and what a copy takes, stays as it was typed.
import { fenceFor, scanLines } from "./fences.ts";

const CJK = /[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/;
const LIST_OR_QUOTE = /^\s*(?:>|[-*+]\s|\d+[.)]\s)/;
const OTHER_BLOCK = /^\s*(?:#{1,6}\s|\||`{3}|~{3})/;
const COMMENT = /^\s*(?:\/\/|\/\*|\*\/|#(?!!)|--\s)/;

const COMMANDS = "git|npm|npx|bun|bunx|pnpm|yarn|docker|kubectl|curl|wget|ssh|scp|cd|ls|mkdir|rm|cp|mv|chmod|chown|brew|apt|apt-get|pip|pip3|python|python3|node|cargo|systemctl|psql|tar|sudo|echo|export|source";
const SUBCOMMAND = /^(?:\$ )?(?:sudo )?(?:git|npm|bun|pnpm|yarn|docker|kubectl|brew|apt|apt-get|pip|pip3|cargo|systemctl) (?:add|apply|branch|build|checkout|ci|clone|commit|compose|delete|describe|dev|diff|disable|enable|exec|fetch|get|images|init|install|list|log|login|logs|merge|ps|publish|pull|push|rebase|remote|remove|reset|restart|run|show|start|stash|status|stop|switch|tag|test|uninstall|up|update|upgrade)(?: \S+)?$/;
const COMMAND = new RegExp(`^(?:\\$ )?(?:${COMMANDS})(?: \\S+)+$`);

const isShell = (line: string) =>
  /^#!/.test(line) || /^\$ \S/.test(line) || /^[A-Z_][A-Z0-9_]*=\S*(?: |$)/.test(line)
  // "git is slow" is a sentence. A command has a known subcommand, a flag, a path or an address, or is `cd` and a name.
  || (COMMAND.test(line) && !/[.?!:,]$/.test(line) && (SUBCOMMAND.test(line) || /^(?:cd|mkdir) \S+$/.test(line) || /\s-{1,2}\w|[/=|&]|\.\w/.test(line)));
const isSql = (line: string) =>
  /^(?:SELECT|INSERT INTO|UPDATE|DELETE FROM|CREATE (?:TABLE|INDEX|UNIQUE|VIEW)|ALTER TABLE|DROP TABLE|FROM|WHERE|(?:LEFT |RIGHT |INNER )?JOIN|ORDER BY|GROUP BY|HAVING|LIMIT|VALUES|RETURNING)\b/.test(line);
const isPython = (line: string, next: string) =>
  /^(?:async )?def \w+\(/.test(line) || /^from [\w.]+ import \S/.test(line) || /^import [\w.]+(?: as \w+)?$/.test(line)
  || (/^@\w[\w.]*(?:\(.*\))?$/.test(line) && /^\s*(?:@\w[\w.]*\(|(?:async )?def |class |export |public |private |protected |static )/.test(next))
  || (/^(?:class|if|elif|else|for|while|try|except|with|finally)\b.*:$/.test(line) && /^\s+\S/.test(next));
const isMarkup = (line: string) => /^<\/?[A-Za-z][\w.-]*(?:\s[^<>]*)?\/?>/.test(line) || /^<(?:!--|!DOCTYPE|\?xml)/i.test(line);
const isJson = (line: string) => /^"[^"]+"\s*:\s*\S/.test(line);
const isScript = (line: string) =>
  /^(?:export )?(?:const|let|var) [\w${[]/.test(line) || /^(?:export (?:default )?)?(?:async )?function\b.*\(/.test(line) || /^import .*["']/.test(line)
  || /=>/.test(line) || /^(?:try|do|else|finally) \{/.test(line) || /^\} ?(?:catch|else|finally|while)\b/.test(line) || /^export (?:default|type|interface|class|\{)/.test(line);
const isOther = (line: string) =>
  /^[()[\]{}]+[;,]?$/.test(line) || /\S \\$/.test(line) || /[{]$/.test(line) || /^[\])}]+[;,)]/.test(line)
  || /^(?:break|continue|return|pass);?$/.test(line)
  || (/;$/.test(line) && /[=()[\]{}]|^(?:return|import|using|use|package|throw|#include)\b/.test(line))
  || /^[\w$.[\]"']+(?:: ?[\w<>[\]| ]+)? ?(?:[-+*/|&?]|\?\?|:)?= ?\S/.test(line)
  || /^(?:(?:await|return|raise|throw|yield|new) )*[\w$.]+\(.*\)[;,]?$/.test(line)
  || /^\.\w+\(/.test(line) || /^#include\b/.test(line) || /^at .+:\d+:\d+\)?$/.test(line);

const isYaml = (line: string, next: string) => /^[\w.-]+:$/.test(line) && /^\s+[\w.-]+:(?:\s|$)/.test(next);
const isDiff = (line: string) => /^(?:diff --git \S|@@ -\d)/.test(line);

type Language = "diff" | "yaml" | "rust" | "go" | "bash" | "sql" | "python" | "html" | "json" | "javascript" | "";

/** The language that a line of code looks like, "" when it could be any, and undefined when the line is not plainly code. */
function languageOf(line: string, next: string): Language | undefined {
  if (isDiff(line)) return "diff";
  if (/^(?:pub )?fn \w+/.test(line)) return "rust";
  if (/^func [\w(]/.test(line)) return "go";
  if (isYaml(line, next)) return "yaml";
  if (isScript(line)) return "javascript";
  if (isPython(line, next)) return "python";
  if (isMarkup(line)) return "html";
  if (isJson(line)) return "json";
  if (isSql(line)) return "sql";
  if (isShell(line)) return "bash";
  return isOther(line) ? "" : undefined;
}

/** The line at the same length, with the text of its strings and comments blanked: words in there say nothing about the line. */
const maskText = (line: string) =>
  line
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, text => text[0] + "_".repeat(text.length - 2) + text[0])
    .replace(/^(\s*<[A-Za-z].*?>)([^<]*)(?=<)/, (_, tag: string, text: string) => tag + "_".repeat(text.length))
    .replace(/(?<!:)\/\/.*$|\/\*.*?(?:\*\/|$)|\s(?:#|--)\s.*$/g, text => " ".repeat(text.length));

/** Words typed straight after pasted code (`});帮我看看`): where they start, or -1. */
function wordsAfterCode(mask: string): number {
  const at = mask.search(CJK);
  return at > 0 && /[;)\]}>'"`]\s*$/.test(mask.slice(0, at)) ? at : -1;
}

const count = (text: string, chars: RegExp) => text.match(chars)?.length ?? 0;

type Block = { end: number; code: string[]; language: Language; rest: string };

/** The code that starts at line `from`, if the lines there are plainly code. No other code starts before `scanned`. */
function codeAt(lines: readonly string[], from: number, inFence: readonly boolean[]): { block?: Block; scanned: number } {
  const votes = new Map<Language, number>();
  let found = 0;
  let depth = 0;
  let inTemplate = false;
  let inComment = false;
  /** How many tags of HTML or JSX are open. */
  let tags = 0;
  let end = from;
  let rest = "";
  let i = from;
  for (; i < lines.length && !inFence[i]; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    if (inComment || /^\s*(?:\/\/|\/\*)/.test(line)) {
      const opened: boolean = inComment || /^\s*\/\*/.test(line);
      inComment = opened && !line.includes("*/");
      // A comment right after code belongs to it, once it is closed.
      if (found > 0 && !inComment && lines.slice(end, i).every(above => above.trim())) end = i + 1;
      continue;
    }
    const mask = maskText(line);
    const open = depth > 0 || inTemplate;
    const comment = COMMENT.test(line);
    if (!comment && CJK.test(mask) && !inTemplate && !((tags > 0 || depth > 0) && /^\s+\S/.test(line) && !LIST_OR_QUOTE.test(line))) {
      const at = wordsAfterCode(mask);
      const head = line.slice(0, at).trim();
      // A quote or a bracket alone closes what is above it.
      if (at > 0 && (languageOf(head, "") !== undefined || (found > 0 && /^[)\]}'"`;,]+$/.test(head)))) {
        found++;
        end = i + 1;
        rest = line.slice(at).trim();
      }
      break;
    }
    // A list in YAML and a removed line in a diff look like a list of Markdown.
    if ((votes.has("diff") && /^(?:[-+ @\\]|index |new |deleted |similarity |rename )/.test(line)) || (votes.has("yaml") && /^\s+\S/.test(line))) {
      found++;
      end = i + 1;
      continue;
    }
    const block = LIST_OR_QUOTE.test(line);
    const language = comment || (block && !open) ? undefined : languageOf(mask.trim(), lines[i + 1] ?? "");
    if (language !== undefined) {
      found++;
      end = i + 1;
      if (language) votes.set(language, (votes.get(language) ?? 0) + 1);
    } else if (found > 0 && /^['"`]+[;,)]*$/.test(line.trim())) {
      end = i + 1;
    } else if (found > 0 && /^\s+\S/.test(line) && !block && lines[i - 1]!.trim()) {
      // An indented line goes with the code above it.
      end = i + 1;
    } else if (!open && !comment) {
      break;
    }
    depth = Math.max(0, depth + count(mask, /[([{]/g) - count(mask, /[)\]}]/g));
    if (count(mask, /`/g) % 2) inTemplate = !inTemplate;
    if (language === "html") tags = Math.max(0, tags + count(mask, /<[A-Za-z](?:[^<>]*[^<>/])?>/g) - count(mask, /<\//g));
    if (/\/\*(?!.*\*\/)/.test(mask)) inComment = true;
  }
  // One line may be a sentence that happens to look like code.
  if (found < 2) return { scanned: i };
  const code = lines.slice(from, end);
  if (rest) code[code.length - 1] = maskSplit(code[code.length - 1]!);
  // JSX has more lines of markup than of script. What comes first tells it from a page with a script in it.
  if (votes.has("javascript") && votes.has("html")) votes.delete([...votes.keys()].find(name => name === "javascript" || name === "html") === "html" ? "javascript" : "html");
  const [language = ""] = [...votes].sort((a, b) => b[1] - a[1])[0] ?? [];
  return { block: { end, code, language, rest }, scanned: i };
}

const maskSplit = (line: string) => line.slice(0, wordsAfterCode(maskText(line))).trimEnd();

const MATH: readonly (readonly [RegExp, RegExp])[] = [[/^\s*\$\$(?!.*\$\$)/, /\$\$/], [/^\s*\\\[(?!.*\\\])/, /\\\]/], [/^\s*\\begin\{/, /\\end\{/]];

/** Marks the lines of formulas that take several lines: an equation looks like an assignment. */
function markMathLines(lines: readonly string[], marked: boolean[]) {
  const unclosed = new Set<RegExp>();
  for (let i = 0; i < lines.length; i++) {
    if (marked[i]) continue;
    const [, close] = MATH.find(([open, end]) => !unclosed.has(end) && open.test(lines[i]!)) ?? [];
    if (!close) continue;
    let end = close.source.includes("end") ? i : i + 1;
    while (end < lines.length && !marked[end] && !close.test(lines[end]!)) end++;
    if (end >= lines.length) unclosed.add(close);
    else if (!marked[end]) for (; i <= end; i++) marked[i] = true;
  }
}

/** Markdown for a message that a person typed: pasted code in a fence, and the indentation of plain lines kept. */
export function fencePastedCode(md: string): string {
  if (!md.includes("\n")) return md;
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const inFence = lines.map(() => false);
  scanLines(lines, (_, i, fence) => { if (fence) inFence[i] = true; });
  markMathLines(lines, inFence);
  const out: string[] = [];
  let inList = false;
  let scanned = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (inFence[i]) {
      out.push(line);
      continue;
    }
    if (LIST_OR_QUOTE.test(line)) inList = true;
    else if (/^\S/.test(line) && !lines[i - 1]?.trim()) inList = false;
    // Code inside a list item belongs to the item, and Markdown keeps it there.
    const at = i >= scanned && line.trim() && !(inList && /^\s/.test(line)) && !/^\s*#(?!!|include)/.test(line) ? codeAt(lines, i, inFence) : undefined;
    if (at) scanned = Math.max(at.scanned, i + 1);
    const block = at?.block;
    if (block) {
      const fence = fenceFor(block.code);
      out.push(fence + block.language, ...block.code, fence);
      if (block.rest) out.push(block.rest);
      inList = false;
      i = block.end - 1;
      continue;
    }
    // Markdown drops the spaces that a line of a paragraph starts with.
    const goesOn = !inList && !!out.at(-1)?.trim() && !inFence[i - 1] && !LIST_OR_QUOTE.test(line) && !OTHER_BLOCK.test(line);
    out.push(goesOn ? line.replace(/^[ \t]+(?=\S)/, space => space.replace(/\t/g, "    ").replace(/ /g, "\u00a0")) : line);
  }
  return out.join("\n");
}
