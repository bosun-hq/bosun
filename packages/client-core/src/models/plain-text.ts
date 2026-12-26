/** Control (C0, DEL, C1), format (bidi marks and isolates, zero-width, BOM, tags) and line or paragraph separators. */
const UNTRUSTED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** `text` cut to at most `max` characters with an ellipsis, never between the halves of a surrogate pair. */
export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
}

/** One untrusted value on one line: line breaks and tabs become a space, anything else that can hide or reorder text is removed. */
export function plainValue(text: string): string {
  return text.replace(/\s+/g, " ").replace(UNTRUSTED, "");
}
