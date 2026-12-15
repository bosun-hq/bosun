// NSH 0.6.1 renders only the first 32 items of an Each eagerly in a packaged
// scroll view. Its placeholders use estimated row sizes, which cannot represent
// flex columns that must fit the viewport together. Keep the groups flat in the
// layout with nested Each blocks, without adding wrapper views between them.
export function columnGroups<T>(columns: readonly T[]): T[][] {
  const size = 30;
  return Array.from({ length: Math.ceil(columns.length / size) },
    (_, i) => columns.slice(i * size, (i + 1) * size));
}
