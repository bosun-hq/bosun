/// <reference path="./markdown-it-fence.d.ts" />

import MarkdownIt from "markdown-it";
import fence from "markdown-it/lib/rules_block/fence.mjs";

export interface FencedBlock {
  /** 0-based position among all fenced blocks of the text, in document order. */
  index: number;
  /** First word of the info string, as written (may be empty). */
  label: string;
  /** Content with container prefixes and fence indentation removed, joined by LF. */
  text: string;
  /** False when the document or container ends without a closing fence. */
  closed: boolean;
}

const parser = new MarkdownIt("commonmark");
// A fence token's map includes the closing marker when present, while its content
// excludes it. Compare while the parser still has this container's indentation.
parser.block.ruler.at("fence", (state, start, end, silent) => {
  const matched = fence(state, start, end, silent);
  const token = matched && !silent ? state.tokens.at(-1) : undefined;
  if (token) {
    token.meta = state.getLines(start + 1, state.line, state.sCount[start]!, true) !== token.content;
  }
  return matched;
}, { alt: ["paragraph", "reference", "blockquote", "list"] });

/** Use the CommonMark tokenizer so HTML, indentation and nested containers agree with rendering. */
export function fencedCodeBlocks(markdown: string): FencedBlock[] {
  const blocks: FencedBlock[] = [];
  for (const token of parser.parse(markdown, {})) {
    if (token.type !== "fence") continue;
    blocks.push({
      index: blocks.length,
      label: token.info.trim().split(/\s+/, 1)[0] ?? "",
      text: token.content.replace(/\n$/, ""),
      closed: token.meta === true,
    });
  }
  return blocks;
}
