// What a recovery-group field (确认恢复码: 第 3 组 / 第 6 组) keeps of what was typed or pasted. Pure: no host APIs, so the
// desktop and phone fields share it and bun tests it. The comparison itself stays in `confirmGroups` (onboarding.ts).

/** A recovery code is eight groups of four letters or digits (`XXXX-XXXX-…`), possibly after a `B1-<account>-` prefix. */
const GROUPS = 8;
const GROUP = 4;

/**
 * The group `group` (1-based) of what the person typed or pasted, as ASCII letters and digits, at most four.
 * - Full-width letters and digits (an input method's full-width mode, `９ＰＲＡ`) become ASCII (NFKC).
 * - Spaces, dashes and other separators are dropped, so `9P RA` or `9P-RA` is `9PRA`.
 * - The whole recovery code pasted into either field yields that field's group, not the code's first four characters.
 * Case is kept: the comparison is case-insensitive.
 */
export function recoveryGroupInput(raw: string, group: number): string {
  const text = raw.normalize("NFKC");
  const tokens = text.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const whole = wholeCodeGroups(tokens);
  if (whole && group >= 1 && group <= GROUPS) return whole[group - 1]!;
  return tokens.join("").slice(0, GROUP);
}

/** The eight groups when `tokens` are a whole recovery code: eight groups of four (the last eight, after any prefix),
 * or the 32 characters of one written without separators. */
function wholeCodeGroups(tokens: readonly string[]): string[] | null {
  if (tokens.length >= GROUPS) {
    const tail = tokens.slice(-GROUPS);
    if (tail.every((token) => token.length === GROUP)) return tail;
  }
  if (tokens.length === 1 && tokens[0]!.length === GROUPS * GROUP) {
    return tokens[0]!.match(/.{4}/g)!;
  }
  return null;
}
