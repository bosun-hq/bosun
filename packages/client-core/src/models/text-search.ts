export function queryWords(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesAll(words: readonly string[], fields: readonly string[]): boolean {
  const lowered = fields.map(f => f.toLowerCase());
  return words.every(word => lowered.some(field => field.includes(word)));
}

/** Takes the fences off code blocks. A block without an end stays as it is. */
function withoutFences(text: string): string {
  let out = "";
  let done = 0;
  for (let open = text.indexOf("```"); open >= 0; open = text.indexOf("```", done)) {
    const lineEnd = text.indexOf("\n", open + 3);
    const end = lineEnd < 0 ? text.length : lineEnd;
    const body = lineEnd < 0 ? end : end + 1;
    const close = text.indexOf("```", body);
    out += text.slice(done, open);
    if (close >= 0) {
      out += text.slice(body, close);
      done = close + 3;
      continue;
    }
    // Nothing closes it below, but it can open and close on one line.
    const last = text.slice(open + 3, end).lastIndexOf("```");
    if (last < 0) return out + text.slice(open);
    done = open + 3 + last + 3;
  }
  return out + text.slice(done);
}

/** Leaves the label of each link, or of each image. A link without a label stays unless `unlabelled`. Reads the text once, also when it is full of brackets that never close. */
export function withoutTargets(text: string, mark: "[" | "![", unlabelled = mark === "!["): string {
  const lastTarget = text.lastIndexOf(")");
  let out = "";
  let done = 0;
  let open = -1;
  for (let i = 0; i < text.length; i++) {
    if (open < 0) {
      // The next bracket that can open, and nothing between here and there matters.
      open = text.indexOf(mark, i);
      if (open < 0) break;
      i = open + mark.length - 1;
      continue;
    }
    i = text.indexOf("]", i);
    if (i < 0) break;
    const label = text.slice(open + mark.length, i);
    if (text[i + 1] === "(" && i + 1 < lastTarget && (label || unlabelled)) {
      out += text.slice(done, open) + label;
      i = text.indexOf(")", i + 2);
      done = i + 1;
    }
    open = -1;
  }
  return out + text.slice(done);
}

/**
 * Strip raw Markdown punctuation into calm, readable plain text for compact excerpts & inline previews.
 */
export function stripMarkdown(raw: string): string {
  const words = withoutFences(raw).replace(/`([^`]+)`/g, "$1");
  return withoutTargets(withoutTargets(words, "!["), "[")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*(>\s?)?/gm, (found, quote?: string) => (quote ? "" : found))
    .replace(/^\s*(?:[-*+]\s+)?(?:\[[ xX]\]\s+)?/gm, "")
    .replace(/^[ \t:|-]+$/gm, line => (line.includes("---") ? "" : line))
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, cells: string) => cells.split("|").map(cell => cell.trim()).filter(Boolean).join(" · "))
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

export function makeSafeExcerpt(text: string, needle?: string, maxLen = 148): string {
  const clean = stripMarkdown(text);
  if (clean.length <= maxLen) return clean;
  if (!needle) return `${clean.slice(0, maxLen - 1)}…`;
  const pos = clean.toLowerCase().indexOf(needle.toLowerCase());
  if (pos < 0) return `${clean.slice(0, maxLen - 1)}…`;
  const start = Math.max(0, pos - 36);
  const end = Math.min(clean.length, pos + needle.length + 92);
  return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
}
