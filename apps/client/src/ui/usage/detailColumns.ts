// The brand marks now sit beside the flexible group name. Only the rank and figures
// have a fixed width. A phone-sized panel wraps the figures onto their own line.
export const PAGE_MAX_WIDTH = 980;
export const PAGE_PADDING = 44;
export const PAGE_PADDING_COMPACT = 20;
export const GROUP_MIN_WIDTH = 160;
const RANK = 28;

export function tableWidth(availableWidth: number, compact: boolean) {
  const padding = compact ? PAGE_PADDING_COMPACT : PAGE_PADDING;
  return Math.max(0, Math.min(PAGE_MAX_WIDTH, availableWidth - padding * 2));
}

export function detailColumns(availableWidth: number, compact: boolean, priced = true) {
  const width = tableWidth(availableWidth, compact);
  const wide = width >= 860;
  const token = wide ? 92 : width < 300 ? 68 : 78;
  const share = wide ? 84 : width < 300 ? 56 : 64;
  const cost = priced ? 152 : 0;
  const wrap = width < RANK + GROUP_MIN_WIDTH + token + share + cost;
  return { wide, rank: RANK, token, share, cost, wrap };
}

export function groupWidth(availableWidth: number, compact: boolean, priced = true) {
  const c = detailColumns(availableWidth, compact, priced);
  return tableWidth(availableWidth, compact) - c.rank - (c.wrap ? 0 : c.token + c.share + c.cost);
}
