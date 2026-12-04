// Type and shadows of Fish Charts (#674). NSH 0.6.1 bundles fonts imported as assets (`import f from
// "./x.ttf"` evaluates to the family name, registered before the first frame), so the charts set Onest
// and Geist Mono (both SIL OFL, licences in assets/licenses). Onest has no CJK glyphs: the list falls
// back per character to the system sans, which is what the Chinese labels use.
import { colorScheme } from "nsh";
import Onest from "../../../../assets/fonts/Onest-Variable.ttf";
import GeistMono from "../../../../assets/fonts/GeistMono-Variable.ttf";
// The licences are imported as assets so they ship in the app bundle beside the fonts (as pdfium's does).
import "../../../../assets/licenses/onest-OFL.txt?url";
import "../../../../assets/licenses/geist-mono-OFL.txt?url";
export { fishColor } from "./color";

export const FISH_SANS = `${Onest}, system-ui`;
export const FISH_MONO = `${GeistMono}, ui-monospace, monospace`;

const tnum = ["tabular-nums"] as ["tabular-nums"];

/** The text styles of a chart: card title 14/500, caption 13/400, ticks 11/400 (active 11/600), bar value
 * 11/500, legend value 12/500, tooltip main value 16/500. Numbers are tabular throughout. */
export const fishText = {
  title: { fontFamily: FISH_SANS, fontSize: 14, fontWeight: "500", fontVariant: tnum },
  caption: { fontFamily: FISH_SANS, fontSize: 13, fontWeight: "400", fontVariant: tnum },
  tick: { fontFamily: FISH_SANS, fontSize: 11, fontWeight: "400", fontVariant: tnum },
  tickActive: { fontFamily: FISH_SANS, fontSize: 11, fontWeight: "600", fontVariant: tnum },
  barValue: { fontFamily: FISH_SANS, fontSize: 11, fontWeight: "500", fontVariant: tnum },
  legend: { fontFamily: FISH_SANS, fontSize: 12, fontWeight: "400", fontVariant: tnum },
  legendValue: { fontFamily: FISH_SANS, fontSize: 12, fontWeight: "500", fontVariant: tnum },
  tipRow: { fontFamily: FISH_SANS, fontSize: 12, fontWeight: "400", fontVariant: tnum },
  tipValue: { fontFamily: FISH_SANS, fontSize: 12, fontWeight: "500", fontVariant: tnum },
  tipMain: { fontFamily: FISH_SANS, fontSize: 16, fontWeight: "500", fontVariant: tnum },
  mono: { fontFamily: FISH_MONO, fontSize: 12, fontWeight: "400", fontVariant: tnum },
} as const;

/** The tooltip's double shadow (a soft drop and a hairline), by the appearance. */
export function tooltipShadow(): string {
  return colorScheme() === "dark"
    ? "0 12px 24px -4px rgba(0,0,0,.4), 0 0 1px rgba(0,0,0,.5)"
    : "0 12px 24px -4px rgba(0,0,0,.08), 0 0 1px rgba(0,0,0,.12)";
}
