/** A piece of the conversation that goes with the next message. */
export interface DraftQuote {
  id: string;
  label: string;
  text: string;
}

const LABEL_CHARS = 36;

export function messageQuoteLabel(md: string): string {
  const firstLine = md.split(/\r\n|\r|\n/).map(line => line.replace(/^\s*(?:>+\s*|#+\s*)/, "").trim()).find(Boolean) ?? "";
  if (!firstLine) return "引用消息";
  const chars = Array.from(firstLine);
  return chars.length > LABEL_CHARS ? `${chars.slice(0, LABEL_CHARS).join("")}…` : firstLine;
}

export const messageQuote = (item: { id: string; md: string }): DraftQuote =>
  ({ id: `msg:${item.id}`, label: messageQuoteLabel(item.md), text: item.md });

/** The same piece is quoted once. */
export const addQuote = (quotes: readonly DraftQuote[], quote: DraftQuote): DraftQuote[] =>
  quotes.some(q => q.id === quote.id) ? [...quotes] : [...quotes, quote];

/** The message as the agent gets it: the quotes first, each line marked, and then what the user wrote. */
export function withQuotes(quotes: readonly DraftQuote[], text: string): string {
  if (quotes.length === 0) return text;
  const quoted = quotes.map(q => q.text.split("\n").map(line => `> ${line}`).join("\n")).join("\n>\n");
  return `${quoted}\n\n${text}`.trimEnd();
}
