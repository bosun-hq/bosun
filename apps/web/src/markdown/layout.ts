// Layout rules of the blocks in a reply (Desktop-Charts), pure: how large a stat tile's value is so it stays on one line, and
// when two titled tables sit side by side. Nothing here draws or reads the theme.
import { textWidth } from "./fish/geometry.ts";

/** A stat tile: its padding and border (px, each side), the value's size range, and how wide a semibold figure runs against `textWidth`. */
export const TILE = { padX: 14, border: 1, maxSize: 20, minSize: 15, semibold: 1.07 } as const;

/** The largest value size (20 down to 15) at which `value` fits on one line in a tile `tileWidth` wide; the smallest when none does. */
export function tileValueSize(value: string, tileWidth: number): number {
  const room = tileWidth - 2 * (TILE.padX + TILE.border);
  if (!(room > 0)) return TILE.maxSize;
  for (let size = TILE.maxSize; size > TILE.minSize; size--) if (textWidth(value, size) * TILE.semibold <= room) return size;
  return TILE.minSize;
}

/** The size a row of tiles shares: the smallest any of its values needs, so the figures of one row read at one size. */
export function rowValueSize(values: readonly string[], widths: readonly number[]): number {
  let size: number = TILE.maxSize;
  values.forEach((value, i) => {
    const w = widths[i];
    if (w && w > 0) size = Math.min(size, tileValueSize(value, w));
  });
  return size;
}

/** Two tables share a row when each gets at least this wide (the pair wraps under it, one under the other). */
export const PAIR = { minWidth: 320, gap: 20 } as const;

/** The least width of one table of a pair in a row `row` wide (0 while unmeasured): never more than the row, so a narrow column holds one table at its own width. */
export const pairMinWidth = (row: number): number => (row > 0 ? Math.min(PAIR.minWidth, row) : PAIR.minWidth);
