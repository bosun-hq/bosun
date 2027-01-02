// A long thread puts only its newest rows on the page. Older ones come in while the reader scrolls up to them.

/** How many rows a thread opens with. What does not fill the screen gets more. */
export const ROWS_AT_FIRST = 60;
/** How many older rows come in at a time. */
export const ROWS_MORE = 40;
/** While the view follows the newest message, rows further back than this go again. */
export const ROWS_AT_MOST = 240;

/** The first row on the page. Rows come and go before it, so it is known by its name, and by its place once the name is gone. */
export interface RowWindow { id: string; index: number }

interface Row { id: string }

export const windowFrom = (rows: readonly Row[], index: number): RowWindow | undefined => {
  const at = Math.max(0, Math.min(index, rows.length - 1));
  return rows[at] && { id: rows[at].id, index: at };
};

export const newestWindow = (rows: readonly Row[]) => windowFrom(rows, rows.length - ROWS_AT_FIRST);

export function firstRow(rows: readonly Row[], window: RowWindow | undefined): number {
  if (!window) return Math.max(0, rows.length - ROWS_AT_FIRST);
  const index = rows[window.index]?.id === window.id ? window.index : rows.findIndex(row => row.id === window.id);
  return index >= 0 ? index : Math.max(0, Math.min(window.index, rows.length - ROWS_AT_FIRST));
}
