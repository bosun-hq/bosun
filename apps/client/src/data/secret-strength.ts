export type SecretStrengthWarning = "short" | "low_entropy";

/** A local heuristic for how often the broker's response check may match incidental text. */
export function secretStrengthWarning(value: string): SecretStrengthWarning | null {
  if (!value) return null;
  const characters = Array.from(value);
  if (characters.length < 12) return "short";
  if (/^\d+$/.test(value)) return "low_entropy";

  const counts = new Map<string, number>();
  for (const char of characters) {
    const folded = char.toLowerCase();
    counts.set(folded, (counts.get(folded) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const share = count / characters.length;
    entropy -= share * Math.log2(share);
  }
  return entropy < 3 ? "low_entropy" : null;
}
