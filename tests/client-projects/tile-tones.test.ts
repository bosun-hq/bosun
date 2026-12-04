// The project tiles' hues (Desktop-Model-Picker 2). The module is pure and apps/client is ignored by `bun test`
// (bunfig.toml), so this file lives here. The initials are 11px, so every pairing must reach 4.5:1 in both
// schemes, on the palette's popover, on a surface (新建项目 dialog) and under the selected row's fill-weak.
import { describe, expect, test } from "bun:test";
import theme from "../../apps/client/theme.json";
import { TILE_TONES, toneIndex } from "../../apps/client/src/projects/tileTone";

type Rgba = [number, number, number, number];
const vars = theme.cssVars as Record<"light" | "dark", Record<string, string>>;
/** A token in a scheme; the dark set lists only what differs from light (success, warning, ... are shared). */
const tok = (scheme: "light" | "dark", name: string): string | undefined => vars[scheme][name] ?? vars.light[name];
const rgba = (hex: string): Rgba => {
  const v = hex.slice(1);
  const at = (i: number) => parseInt(v.slice(i, i + 2), 16);
  return [at(0), at(2), at(4), v.length > 6 ? at(6) / 255 : 1];
};
const over = (fg: Rgba, bg: Rgba, alpha = fg[3]): Rgba => [0, 1, 2].map((i) => fg[i]! * alpha + bg[i]! * (1 - alpha)).concat(1) as Rgba;
const luminance = (c: Rgba) => {
  const lin = (x: number) => ((x / 255) <= 0.03928 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
};
const contrast = (a: Rgba, b: Rgba) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

/** The tile's fill: 10% of its tint, or the fill token as it is for the grey tile. */
const fill = (scheme: "light" | "dark", tint: string, base: Rgba): Rgba =>
  tint === "fill" ? over(rgba(tok(scheme, "fill")!), base) : over(rgba(tok(scheme, tint)!), base, 0.1);

describe("tile tones", () => {
  for (const scheme of ["light", "dark"] as const) {
    const popover = rgba(tok(scheme, "popover")!);
    const bases: [string, Rgba][] = [
      ["popover", popover],
      ["surface", rgba(tok(scheme, "surface")!)],
      ["selected row", over(rgba(tok(scheme, "fill-weak")!), popover)],
    ];
    for (const [i, tone] of TILE_TONES.entries()) {
      for (const [name, base] of bases) {
        const ink = scheme === "dark" ? tone.inkDark ?? tone.ink : tone.ink;
        test(`${scheme}: ${ink} on the ${tone.tint} tile (${i}) over ${name} is at least 4.5:1`, () => {
          expect(tok(scheme, ink)).toBeDefined();
          expect(contrast(rgba(tok(scheme, ink)!), fill(scheme, tone.tint, base))).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
  }

  test("the classes in ProjectPicker.tsx are the table's tokens, in the same order", async () => {
    const source = await Bun.file(new URL("../../apps/client/src/ui/ProjectPicker.tsx", import.meta.url)).text();
    const table = /const tones: \[string, string\]\[\] = \[([\s\S]*?)\];/.exec(source)?.[1] ?? "";
    const pairs = [...table.matchAll(/\["([^"]+)", "([^"]+)"\]/g)].map((m) => [m[1], m[2]]);
    expect(pairs).toEqual(TILE_TONES.map((tone) => [tone.tint === "fill" ? "bg-fill" : `bg-${tone.tint}/10`, `text-${tone.ink}${tone.inkDark ? ` dark:text-${tone.inkDark}` : ""}`]));
  });

  test("a name always gets the same hue, and the board's fixture names get the board's six hues", () => {
    expect(toneIndex("pay-gateway")).toBe(toneIndex("pay-gateway"));
    const hue = (name: string) => TILE_TONES[toneIndex(name)]!.tint;
    // Desktop-Model-Picker 2: PG blue, PC green, BH orange, PW lavender, FS amber, HK grey. The multiplier is fitted to these names.
    expect(["pay-gateway", "pay-core", "berth", "platform-web", "fish", "honk"].map(hue))
      .toEqual(["series-codex", "success", "series-claude", "series-dsh", "warning", "fill"]);
  });
});
