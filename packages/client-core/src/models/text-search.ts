export function queryWords(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesAll(words: readonly string[], fields: readonly string[]): boolean {
  const lowered = fields.map(f => f.toLowerCase());
  return words.every(word => lowered.some(field => field.includes(word)));
}

/**
 * Strip raw Markdown punctuation into calm, readable plain text for compact excerpts & inline previews.
 */
export function stripMarkdown(raw: string): string {
  return raw
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*(?:[-*+]\s+)?(?:\[[ xX]\]\s+)?/gm, "")
    .replace(/^[ \t]*\|?[ \t:|-]*-{3,}[ \t:|-]*$/gm, "")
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
