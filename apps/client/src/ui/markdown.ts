// Typography of Markdown in messages (Desktop-Thread): `TextView` brings the parts (headings,
// emphasis, lists, quotes, code, tables, rules); these are the design's sizes and ink for them,
// in theme.json's tokens. Headings are medium weight and step down from 16pt to the 14pt body,
// so a reply with a heading still reads as a message, not a document.
import type { TextViewClasses } from "nsh/base";

function parts(body: string, leading: string, ink: string): TextViewClasses {
  return {
    root: `${body} ${ink}`,
    paragraph: leading,
    heading: "font-medium text-title",
    heading1: "text-base leading-6",
    heading2: "text-[15px] leading-6",
    heading3: "text-sm leading-[22px]",
    heading4: "text-sm leading-[22px]",
    heading5: "text-sm leading-[22px]",
    heading6: "text-sm leading-[22px] text-subtitle",
    blockquote: "border-hairline text-subtitle",
    listMarker: "text-description",
    // A task list in a message is read-only: no press on a box (the view was given no `onTaskPress`, which only moves the choice to the app).
    taskMarker: "pointer-events-none",
    code: "font-mono text-xs text-code-fg rounded-md px-1 py-0.5",
    rule: "border-hairline",
    // A table inside a list or a quote (a top-level one is a ```bosun-table block, see charts/): the same quiet
    // look, rows ruled below, no box and no column lines, a header one step under the body in the description ink.
    table: "rounded-none border-0",
    tableScroll: "rounded-none border-0",
    tableHead: "bg-transparent",
    tableRow: "border-0 border-b border-hairline",
    tableHeaderCell: "bg-transparent text-xs font-semibold text-description",
    tableCell: "min-w-[72px] border-0 px-2 py-1.5 text-[13px]",
  };
}

/** An agent reply and the task brief: 14pt text in 22pt lines. */
export const replyMarkdown = parts("text-sm", "leading-[22px]", "text-body");
/** An issue's description and comments (Desktop-PR-Issue): the reply's size. A done task item keeps the body ink and is not struck
 * (the text view strikes and mutes it by default, which a checklist of work to do should not be: GitHub does not either). */
export const issueMarkdown: TextViewClasses = { ...replyMarkdown, listItemContent: "no-underline text-body" };
/** The user's own bubble. */
export const bubbleMarkdown = parts("text-sm", "leading-[22px]", "text-title");
/** Text inside a card (subtask body, plan): 13pt text in 20pt lines. */
export const cardMarkdown = parts("text-[13px]", "leading-5", "text-body");

/** The iPhone's reply (Mobile-Thread): 17pt text in 24pt lines, inline code at 14pt. */
export const phoneReplyMarkdown: TextViewClasses = {
  ...parts("text-[17px]", "leading-6", "text-body"),
  heading1: "text-xl leading-7", heading2: "text-lg leading-7", heading3: "text-[17px] leading-6",
  heading4: "text-[17px] leading-6", heading5: "text-[17px] leading-6", heading6: "text-[17px] leading-6 text-subtitle",
  code: "font-mono text-sm text-code-fg rounded-md px-1 py-0.5",
};
/** The iPhone's own bubble: the reply's size on `--fill`. */
export const phoneBubbleMarkdown: TextViewClasses = { ...phoneReplyMarkdown, root: "text-[17px] text-title" };
/** Phone cards: 15pt text in 21pt lines (Mobile-Thread). */
export const phoneCardMarkdown = parts("text-[15px]", "leading-[21px]", "text-body");
