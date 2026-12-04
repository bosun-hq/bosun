// How often each block of a message was made (#578): a test counts what `TextView` made again while a reply streamed (a block
// that was not changed must not be), by switching this on in its app. Off, `countMake` does nothing: no state, no cost.
export const makes: { on: boolean; counts: Record<string, number> } = { on: false, counts: {} };

/** Records that the block `key` (kind and id) was made. */
export function countMake(key: string) {
  if (makes.on) makes.counts[key] = (makes.counts[key] ?? 0) + 1;
}
