// Fish Charts (#674): the palette's rules and values in the theme (light and dark), and motion's timings.
import { expect, test } from "bun:test";
import theme from "../../apps/client/theme.json";
import { barDelay, barsTotal, duration, inViewEnough, MOTION, pollDelay, REVEAL, revealStep } from "../../apps/client/src/ui/charts/fish/motion";
import { foldToOther, OTHER_KEY, SERIES_TOKENS, seriesTokens, tokenOf } from "../../apps/client/src/ui/charts/fish/palette";

const light = theme.cssVars.light as Record<string, string>;
const dark = theme.cssVars.dark as Record<string, string>;

test("the theme carries the Fish palette, light and dark, in order", () => {
  expect(SERIES_TOKENS.map((t) => light[t])).toEqual(["#2563eb", "#d6409f", "#8b5cf6", "#65a30d", "#0891b2", "#ea580c", "#0ea271", "#e39600"]);
  expect(SERIES_TOKENS.map((t) => dark[t])).toEqual(["#3b82f6", "#e05fb0", "#8b5cf6", "#6aaa12", "#06a6c9", "#f06a1d", "#10b981", "#d99400"]);
  expect(light["fish-other"]).toBe("#c4b7b4");
  expect(dark["fish-other"]).toBe("#615a57");
  expect(light["fish-single"]).toBe("#25211e");
  expect(light["fish-highlight"]).toBe("#2563eb");
  expect(light["fish-previous"]).toBe("#d2c8c4");
});

test("the theme carries the card, border, grid and baseline colours of Fish", () => {
  // rgba(96,32,0,.063) is #60200010; rgba(255,220,198,.12) is #ffdcc61f.
  expect(light["fish-card-border"]).toBe("#60200010");
  expect(dark["fish-card-border"]).toBe("#ffdcc61f");
  expect(light.background).toBe("#fbfaf9");
  expect(light.card).toBe("#ffffff");
  expect(dark.background).toBe("#1d1d1c");
  expect(dark.card).toBe("#242321");
  // rgba(96,32,0,.055) = 0x0e, rgba(73,21,0,.10) = 0x1a; dark rgba(255,220,198,.06) = 0x0f, rgba(255,232,220,.12) = 0x1f.
  expect(light["fish-grid"]).toBe("#6020000e");
  expect(light["fish-baseline"]).toBe("#4915001a");
  expect(dark["fish-grid"]).toBe("#ffdcc60f");
  expect(dark["fish-baseline"]).toBe("#ffe8dc1f");
});

test("every Fish token exists in both appearances", () => {
  const names = Object.keys(light).filter((k) => k.startsWith("fish-"));
  expect(names.length).toBeGreaterThanOrEqual(16);
  expect(Object.keys(dark).filter((k) => k.startsWith("fish-")).sort()).toEqual(names.sort());
});

test("one series is the single-series ink, several take the palette in order", () => {
  expect(seriesTokens(1)).toEqual(["fish-single"]);
  expect(seriesTokens(3)).toEqual(["fish-1", "fish-2", "fish-3"]);
  expect(seriesTokens(8)).toEqual([...SERIES_TOKENS]);
  expect(seriesTokens(9)[8]).toBe("fish-other");
  expect(tokenOf(0, 1)).toBe("fish-single");
  expect(tokenOf(1, 3)).toBe("fish-2");
  expect(tokenOf(20, 30)).toBe("fish-other");
});

test("series past the eighth fold into Other, added up", () => {
  const series = Array.from({ length: 11 }, (_, i) => ({ key: `s${i}`, label: `S${i}`, values: [i, 1] }));
  const folded = foldToOther(series, "Other");
  expect(folded.length).toBe(9);
  expect(folded.slice(0, 8).map((s) => s.key)).toEqual(series.slice(0, 8).map((s) => s.key));
  expect(folded[8]).toEqual({ key: OTHER_KEY, label: "Other", values: [8 + 9 + 10, 3] });
  const eight = series.slice(0, 8);
  expect(foldToOther(eight, "Other")).toEqual(eight);
  expect(seriesTokens(folded.length)[8]).toBe("fish-other");
});

test("motion: bars grow 700ms 22ms apart, lines draw 1.1s, areas fade 900ms after 350ms", () => {
  expect(MOTION.barGrow).toBe(700);
  expect(MOTION.barStagger).toBe(22);
  expect(MOTION.lineDraw).toBe(1100);
  expect(MOTION.areaFade).toBe(900);
  expect(MOTION.areaDelay).toBe(350);
  expect(MOTION.morph).toBe(520);
  expect(MOTION.hotspot).toBe(240);
  expect(MOTION.tooltip).toBe(220);
  expect(MOTION.highlight).toBe(200);
  expect(MOTION.easing).toEqual([0.2, 0.8, 0.2, 1]);
  expect(MOTION.inView).toBe(0.2);
});

test("the bar stagger is 22ms, squeezed for a long row", () => {
  expect([0, 1, 2, 3].map((i) => barDelay(i, 10))).toEqual([0, 22, 44, 66]);
  expect(barDelay(0, 1)).toBe(0);
  expect(barDelay(89, 90)).toBeLessThanOrEqual(MOTION.staggerBudget);
  expect(barDelay(29, 30)).toBe(Math.round(29 * Math.min(22, 600 / 29)));
  expect(barsTotal(10)).toBe(9 * 22 + 700);
});

test("reduced motion has no duration", () => {
  expect(duration(700, false)).toBe(700);
  expect(duration(700, true)).toBe(0);
});

test("a chart starts when about 20% of it is in view", () => {
  // A chart 400 tall in a 900 viewport.
  expect(inViewEnough(100, 400, 900)).toBe(true);
  expect(inViewEnough(850, 400, 900)).toBe(false); // 50 of 400 visible
  expect(inViewEnough(820, 400, 900)).toBe(true); // 80 of 400: exactly 20%
  expect(inViewEnough(-320, 400, 900)).toBe(true); // 80 visible at the top
  expect(inViewEnough(-330, 400, 900)).toBe(false);
  expect(inViewEnough(1200, 400, 900)).toBe(false);
});

test("a chart waits for the view with a growing, capped interval", () => {
  expect([0, 1, 2, 3, 4, 5, 20].map(pollDelay)).toEqual([200, 300, 450, 500, 500, 500, 500]);
  expect(REVEAL.giveUpAfter).toBe(2000);
});

test("a chart in view starts; one out of view waits, however long", () => {
  expect(revealStep(0, { top: 100, height: 400 }, 900, 200)).toEqual({ start: true, unknownMs: 0 });
  expect(revealStep(1500, { top: 2000, height: 400 }, 900, 500)).toEqual({ start: false, unknownMs: 0 });
});

test("a chart whose place is unknown (null, a failed measure) starts anyway after 2 seconds", () => {
  for (const unknown of [null, "error"] as const) {
    let state = { start: false, unknownMs: 0 };
    let elapsed = 0;
    let polls = 0;
    while (!state.start && polls < 50) {
      const waited = pollDelay(polls);
      state = revealStep(state.unknownMs, unknown, 900, waited);
      elapsed += waited;
      polls++;
    }
    expect(state.start).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(REVEAL.giveUpAfter);
    expect(elapsed).toBeLessThan(REVEAL.giveUpAfter + REVEAL.pollMax);
  }
  // One good answer resets the count.
  expect(revealStep(1900, { top: 5000, height: 300 }, 900, 500).unknownMs).toBe(0);
});
