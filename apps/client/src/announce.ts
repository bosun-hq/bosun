// What 播报 reads out. Pure, so it runs under `nsh test` (ReplyAnnouncement.test.ts).

/** The longest reply text read out, in characters (code points). */
export const ANNOUNCE_LIMIT = 500;

/** A start within this long of the person's own send is not announced: they just did it. */
export const OWN_SEND_MS = 8_000;

/**
 * A reply as speech: Markdown syntax removed, code and tables reduced to their words, whitespace collapsed, cut on a code
 * point. Only syntax is removed: `a < b and c > d`, `snake_case_name.py` and `2*3*4` are read as written. Emphasis marks
 * count only at a word edge, and only real tags (`<b>`, `</div>`) are dropped.
 */
export function replyAnnouncement(markdown: string, limit = ANNOUNCE_LIMIT): string {
  const text = markdown
    .replace(/```[^\n]*\n([\s\S]*?)```/g, " $1 ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[A-Za-z][^>\n]*>/g, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, "")
    .replace(/\|/g, " ")
    .replace(/`([^`\n]*)`/g, "$1")
    .replace(/(?<![\w*])\*\*(?=\S)([^\n]*?\S)\*\*(?![\w*])/g, "$1")
    .replace(/(?<![\w_])__(?=\S)([^\n]*?\S)__(?![\w_])/g, "$1")
    .replace(/(?<![\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])/g, "$1")
    .replace(/(?<!\w)_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g, "$1")
    .replace(/~~(?=\S)([^\n]*?\S)~~/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  const points = Array.from(text);
  return points.length > limit ? `${points.slice(0, limit).join("")}…` : text;
}

/** A run that starts in the thread the person is in is announced, unless they sent the message themselves a moment ago. */
export function announcesStart(input: { working: boolean; wasWorking: boolean; sentAt: number; now: number }): boolean {
  return input.working && !input.wasWorking && input.now - input.sentAt >= OWN_SEND_MS;
}
