// Which columns the usage page's 明细 table shows (Usage-Cost board): the board's five (group, 运行时,
// token, 占比, 费用; the token view has no 费用) when the table has the room, fewer when it has not. The group column is the one
// that gives: it shrinks, and its label truncates. The number columns have a fixed width and are never
// cut; when they cannot all fit beside a readable group column, the least important ones are dropped
// instead. Plain numbers, no UI imports, so the decision has unit tests.

/** The page's own limits (UsageView): the content column's widest and its side padding. */
export const PAGE_MAX_WIDTH = 1120;
export const PAGE_PADDING = 24;
/** A window under this width (`usageCompact`) pads the page less. */
export const PAGE_PADDING_COMPACT = 16;
/** Each row's own side padding (px-4). */
const ROW_PADDING = 32;
/** The narrowest the group column may get before columns are dropped: enough for a machine name or a
 * day, a longer one truncates. */
export const GROUP_MIN_WIDTH = 160;

export type DetailColumns = {
  /** The board's full table (every column). */
  wide: boolean;
  /** The columns shown, 0 for one that is dropped. The group column takes what is left. */
  runtime: number;
  token: number;
  share: number;
  cost: number;
};

/** Widest cost cell text, "US$12,345.67 · 部分" in semibold, with room to spare. */
const COST_WIDTH = 152;

const FULL: DetailColumns = { wide: true, runtime: 223, token: 150, share: 152, cost: 250 };
/** 占比 stays in every size (the cost table is the cost share too); the runtime column goes first, then the number columns narrow. */
const MEDIUM: DetailColumns = { wide: false, runtime: 223, token: 96, share: 72, cost: COST_WIDTH };
const COMPACT: DetailColumns = { wide: false, runtime: 0, token: 80, share: 72, cost: COST_WIDTH };

/** The token view has no cost column (no money in it), so the share stays and the table fits sooner. */
const FULL_TOKENS: DetailColumns = { wide: true, runtime: 223, token: 150, share: 152, cost: 0 };
const MEDIUM_TOKENS: DetailColumns = { wide: false, runtime: 223, token: 120, share: 100, cost: 0 };
const COMPACT_TOKENS: DetailColumns = { wide: false, runtime: 0, token: 96, share: 90, cost: 0 };

const fixed = (c: DetailColumns) => c.runtime + c.token + c.share + c.cost;

/** The width of the table's rows: the main column less the page's padding, capped at the page's maximum. */
export function tableWidth(availableWidth: number, windowCompact: boolean): number {
  const padding = windowCompact ? PAGE_PADDING_COMPACT : PAGE_PADDING;
  return Math.max(0, Math.min(PAGE_MAX_WIDTH, availableWidth - padding * 2) - ROW_PADDING);
}

/** `availableWidth` is the main column's width (the window less the open sidebar), not the window's. */
export function detailColumns(availableWidth: number, windowCompact: boolean, priced = true): DetailColumns {
  const room = tableWidth(availableWidth, windowCompact);
  const [full, medium, compact] = priced ? [FULL, MEDIUM, COMPACT] : [FULL_TOKENS, MEDIUM_TOKENS, COMPACT_TOKENS];
  for (const columns of [full, medium]) if (room >= GROUP_MIN_WIDTH + fixed(columns)) return columns;
  return compact;
}

/** The group column's width at `availableWidth` (what the flexible column gets). */
export function groupWidth(availableWidth: number, windowCompact: boolean, priced = true): number {
  return tableWidth(availableWidth, windowCompact) - fixed(detailColumns(availableWidth, windowCompact, priced));
}
