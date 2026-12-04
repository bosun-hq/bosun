// The hue of a project's two-letter tile (Desktop-Model-Picker 2). Pure, so the contrast of every
// pairing and the hue of the board's names can be pinned in a test against theme.json. The Tailwind
// classes live next to the tile in `ui/ProjectPicker.tsx` (the stylesheet scan reads TSX) in the same order.

export type TileTone = {
  /** The theme token the fill tints (10% of it), or `fill` for the grey tile, which uses `bg-fill` as is. */
  tint: string;
  /** The initials' color: an ink token that reaches 4.5:1 on the fill in light (and in dark, unless `inkDark` says otherwise). */
  ink: string;
  /** The initials' color in dark where `ink` falls short there. */
  inkDark?: string;
};

/** Six hues. The tints carry the hue; the initials use accessible ink tokens, because the series colors
 * themselves are only 2.3 to 4:1 on their own tint. Orange has no accessible token of its own, so it uses
 * the orange-red `syntax-attr` (`warning-fg` in dark); amber (`warning-fg` is 3.6:1 in light) and grey use the
 * warm `subtitle`; lavender is `series-dsh` in light and `info-fg` in dark, where `series-dsh` is 4.1:1. */
export const TILE_TONES: readonly TileTone[] = [
  { tint: "series-claude", ink: "syntax-attr", inkDark: "warning-fg" },
  { tint: "fill", ink: "subtitle" },
  { tint: "series-dsh", ink: "series-dsh", inkDark: "info-fg" },
  { tint: "series-codex", ink: "info-fg" },
  { tint: "warning", ink: "subtitle" },
  { tint: "success", ink: "success-fg" },
];

/** The multiplier of the name hash. It is fitted to the board's fixture names (pay-gateway, pay-core, berth,
 * platform-web, fish, honk): it sends them to the six different hues the board shows. It does not claim to
 * spread arbitrary names evenly; a name always gets the same hue. */
const HASH_MULTIPLIER = 14;

export const toneIndex = (name: string): number =>
  [...name].reduce((hash, c) => (hash * HASH_MULTIPLIER + c.charCodeAt(0)) >>> 0, 0) % TILE_TONES.length;
