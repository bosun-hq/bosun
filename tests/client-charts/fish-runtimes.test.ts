// Fish Charts (#674): a runtime has one colour, whatever a filter or a range leaves on the page.
import { expect, test } from "bun:test";
import theme from "../../apps/client/theme.json";
import { knownRuntimeToken, runtimeToken, runtimeTokens } from "../../apps/client/src/ui/charts/fish/runtimes";

const light = theme.cssVars.light as Record<string, string>;
const ALL = ["Claude Code", "Codex", "DSH"];

test("known runtimes have fixed identity colours: Claude Code orange, Codex blue, DSH violet", () => {
  expect(knownRuntimeToken("Claude Code")).toBe("fish-6");
  expect(knownRuntimeToken("Codex")).toBe("fish-1");
  expect(knownRuntimeToken("DSH")).toBe("fish-3");
  expect(light["fish-6"]).toBe("#ea580c");
  expect(light["fish-1"]).toBe("#2563eb");
  expect(light["fish-3"]).toBe("#8b5cf6");
  expect(runtimeToken("Claude Code · Opus")).toBe("fish-6");
});

test("the colour does not depend on which runtimes are present", () => {
  const subsets = [[0], [1], [2], [0, 1], [0, 2], [1, 2], [0, 1, 2], [2, 1, 0]];
  for (const subset of subsets) {
    const map = runtimeTokens(subset.map((i) => ALL[i]!));
    for (const i of subset) expect(map.get(ALL[i]!)).toBe(runtimeToken(ALL[i]!));
  }
  // Codex alone is blue, not the single-series ink; Claude Code without Codex is still orange.
  expect(runtimeTokens(["Codex"]).get("Codex")).toBe("fish-1");
  expect(runtimeTokens(["Claude Code"]).get("Claude Code")).toBe("fish-6");
  expect(runtimeTokens([]).size).toBe(0);
});

test("the Cost and Limits tabs agree: both ask the same map", () => {
  // Cost lists the runtimes with usage, Limits those with quota; a runtime in both gets one colour.
  const cost = runtimeTokens(["Codex", "DSH"]);
  const limits = runtimeTokens(["Claude Code", "Codex"]);
  expect(cost.get("Codex")).toBe(limits.get("Codex"));
});

test("unknown runtimes take the free Fish slots in order by name, then Other", () => {
  const names = ["Zed", "Aider", "Amp", "Goose", "Cline", "Cursor", "Opencode"];
  const map = runtimeTokens(["Claude Code", ...names]);
  expect(map.get("Claude Code")).toBe("fish-6");
  const extra = ["Antigravity", "Grok", "OpenCode"].map(runtimeToken);
  expect(extra).toEqual(["fish-2", "fish-4", "fish-5"]);
  expect(["Aider", "Amp", "Cline", "Cursor", "Goose"].map((n) => map.get(n))).toEqual([
    "fish-7", "fish-8", "fish-other", "fish-other", "fish-other",
  ]);
  expect(map.get("Opencode")).toBe("fish-other");
  expect(map.get("Zed")).toBe("fish-other");
  const taken = new Set(["fish-6", "fish-1", "fish-3", ...extra]);
  for (const n of ["Aider", "Amp", "Cline", "Cursor", "Goose"]) expect(taken.has(map.get(n)!)).toBe(false);
  expect(runtimeToken("Nobody")).toBe("fish-other");
});
