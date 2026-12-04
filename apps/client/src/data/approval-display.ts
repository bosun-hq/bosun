// Display-layer formatting for approval commands (never affects cryptographic `bind`, which hashes raw `action`).

/** Matches bosund's `visibleApprovalText`: escapes every control, bidi, and separator character. */
export function visibleApprovalText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}

/** Keeps real LF newlines (`\n`) for multiline shell commands while escaping every other control/bidi/separator character. */
export function visibleApprovalCommandText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
    char === "\n" ? "\n" : `\\u{${char.codePointAt(0)!.toString(16)}}`,
  );
}

const shellOf = (value: unknown): string | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const shell = (value as Record<string, unknown>).shell;
  return typeof shell === "string" ? shell : undefined;
};

/**
 * Formats an approval record's command for display:
 * - If `displayValue` is `{ shell }` produced by an older daemon's `visibleApprovalText(rawShell)` and
 *   matches `actionValue = { shell: rawShell }` unambiguously, restores real `\n` from `rawShell` while
 *   keeping any literal `\u{a}` typed in `rawShell` intact and keeping `\r`, `\x1b`, bidi chars escaped.
 * - Never modifies `bind` or guesses when `displayValue` does not match `actionValue`.
 */
export function formatApprovalCommandDisplay(displayValue: unknown, actionValue: unknown): string {
  const displayShell = shellOf(displayValue);
  const rawShell = shellOf(actionValue);

  if (displayShell !== undefined) {
    if (rawShell !== undefined && visibleApprovalText(rawShell) === displayShell) {
      return visibleApprovalCommandText(rawShell);
    }
    return displayShell;
  }

  if (rawShell !== undefined) {
    return visibleApprovalCommandText(rawShell);
  }

  const fallback = displayValue ?? actionValue;
  if (Array.isArray(fallback)) {
    return fallback.filter((s): s is string => typeof s === "string").join(" ");
  }
  return "";
}
