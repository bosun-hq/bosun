import { expect, test } from "bun:test";
import { cssVars } from "../../apps/client/theme.json";

function luminance(color: string, background = color) {
  const channels = (token: string) => token.slice(1).match(/../g)!.map(v => parseInt(v, 16) / 255);
  const base = channels(background);
  const front = channels(color);
  const alpha = front[3] ?? 1;
  return [0.2126, 0.7152, 0.0722].reduce((total, weight, i) => {
    const c = front[i]! * alpha + base[i]! * (1 - alpha);
    return total + weight * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }, 0);
}
const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

for (const scheme of ["light", "dark"] as const) {
  test(scheme + " has semantic status and diff tokens and a distinguishable switch in both positions", () => {
    const palette = cssVars[scheme];
    for (const name of ["success", "warning", "diff-add-emphasis", "diff-del-emphasis", "diff-add-bar", "diff-del-bar"] as const) {
      expect(palette[name]).toBeTruthy();
    }
    for (const bg of [palette.surface, palette.card, palette.background, palette.popover]) {
      const track = luminance(palette["fill-strong"], bg);
      expect(contrast(luminance(palette.subtitle), track)).toBeGreaterThanOrEqual(3);
    }
    expect(contrast(luminance(palette["primary-foreground"]), luminance(palette.primary))).toBeGreaterThanOrEqual(3);
  });
}
