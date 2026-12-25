// Fish Charts palette rules (#674), pure: which theme token a series takes. The colours themselves
// live in `tokens.css` (`--fish-*`, light and dark); nothing here is a colour value.

/** The theme tokens of the eight series colours, in order. */
export const SERIES_TOKENS = ["fish-1", "fish-2", "fish-3", "fish-4", "fish-5", "fish-6", "fish-7", "fish-8"] as const;
export const OTHER_TOKEN = "fish-other";
export const SINGLE_TOKEN = "fish-single";
export const HIGHLIGHT_TOKEN = "fish-highlight";
export const PREVIOUS_TOKEN = "fish-previous";

export type FishToken =
  | (typeof SERIES_TOKENS)[number]
  | typeof OTHER_TOKEN
  | typeof SINGLE_TOKEN
  | typeof HIGHLIGHT_TOKEN
  | typeof PREVIOUS_TOKEN
  | "fish-grid"
  | "fish-baseline"
  | "fish-card-border"
  | "fish-hover";

/** The key of the series that stands for everything past the eighth. */
export const OTHER_KEY = "other";

/**
 * The token of each of `count` series, in order: one series takes the single-series ink, otherwise the
 * palette in order (the series folded into Other by `foldToOther` take the Other token).
 */
export function seriesTokens(count: number): FishToken[] {
  if (count <= 1) return [SINGLE_TOKEN];
  return Array.from({ length: count }, (_, i) => (i < SERIES_TOKENS.length ? SERIES_TOKENS[i]! : OTHER_TOKEN));
}

export type Foldable = { key: string; label: string; values: number[] };

/**
 * Keeps the first `limit` series (8) and adds up the rest into one Other series, per position. The
 * series come in the order they should be coloured (largest first, by the caller's own ranking).
 */
export function foldToOther<T extends Foldable>(series: T[], otherLabel: string, limit = SERIES_TOKENS.length): (T | Foldable)[] {
  if (series.length <= limit) return series;
  const kept = series.slice(0, limit);
  const rest = series.slice(limit);
  const width = Math.max(...rest.map(s => s.values.length));
  const values = Array.from({ length: width }, (_, i) => rest.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  return [...kept, { key: OTHER_KEY, label: otherLabel, values }];
}

/**
 * The token of a series by its position among `count` (after folding): the eight palette colours,
 * then Other. A lone series is the single-series ink.
 */
export function tokenOf(index: number, count: number): FishToken {
  return seriesTokens(count)[index] ?? OTHER_TOKEN;
}
