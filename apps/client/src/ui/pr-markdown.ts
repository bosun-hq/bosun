import { TextView, type TextViewBlock, type TextViewDocument, type TextViewInline } from "nsh/base";
import { pullRequestLink } from "../data/pull-requests";

export const PR_LINK_NODE = "bosun-pr-link";

/** Convert verified Markdown link nodes only. Code, escaped text and image URLs stay inert. */
export function withPullRequestLinks(document: TextViewDocument): TextViewDocument {
  const inline = (items: TextViewInline[]): TextViewInline[] => items.map((item) => {
    if (item.type === "link") {
      const ref = pullRequestLink(item.url);
      if (ref && !item.content.some((child) => child.type === "image")) {
        const text = TextView.plainText({ blocks: [{ type: "paragraph", content: item.content }] });
        return { type: "custom", name: PR_LINK_NODE, attributes: { url: item.url }, text };
      }
      return item;
    }
    return "content" in item && item.content ? { ...item, content: inline(item.content) } : item;
  });
  const blocks = (items: TextViewBlock[]): TextViewBlock[] => items.map((item) => {
    switch (item.type) {
      case "paragraph": case "heading": return { ...item, content: inline(item.content) };
      case "blockquote": return { ...item, children: blocks(item.children) };
      case "details": return { ...item, summary: inline(item.summary), children: blocks(item.children) };
      case "list": return { ...item, items: item.items.map((row) => ({ ...row, children: blocks(row.children) })) };
      case "table": {
        const row = (cells: typeof item.head) => cells.map((cell) => ({ ...cell, content: inline(cell.content) }));
        return { ...item, head: row(item.head), rows: item.rows?.map(row) };
      }
      default: return item;
    }
  });
  return {
    blocks: blocks(document.blocks),
    footnotes: document.footnotes?.map((note) => ({ ...note, children: blocks(note.children) })),
  };
}
