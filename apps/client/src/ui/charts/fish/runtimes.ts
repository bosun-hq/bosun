// The identity colours of the runtimes in charts (#674): fixed, whatever runtimes a filter or a range leaves.
// The nearest Fish slots to the app's brand colours: Claude Code the orange (fish-6), Codex the blue (fish-1),
// DSH the violet (fish-3) (data/runtime-registry.ts). A runtime nobody knows takes the free Fish slots in order (by name,
// so it is stable), then Other. One runtime alone is not the single-series ink: that stays for charts of one generic series.
import { CHART_TOKENS, chartToken } from "../../../data/runtime-registry";
import { OTHER_TOKEN, SERIES_TOKENS, type FishToken } from "./palette";

/** The slots no known runtime holds, in Fish order. */
const FREE: FishToken[] = SERIES_TOKENS.filter(token => !CHART_TOKENS.has(token));

/** The fixed colour of a known runtime; null for one the app has no identity for. */
export const knownRuntimeToken = (runtime: string): FishToken | null => chartToken(runtime);

/** The colour of each of `runtimes`: known ones fixed, the others the free slots by name, then Other. */
export function runtimeTokens(runtimes: readonly string[]): Map<string, FishToken> {
  const out = new Map<string, FishToken>();
  const unknown: string[] = [];
  for (const runtime of runtimes) {
    const known = knownRuntimeToken(runtime);
    if (known) out.set(runtime, known);
    else if (!unknown.includes(runtime)) unknown.push(runtime);
  }
  unknown.sort().forEach((runtime, i) => out.set(runtime, FREE[i] ?? OTHER_TOKEN));
  return out;
}

/** One runtime's colour where the page has no list of runtimes (a row of a table, a tile). */
export const runtimeToken = (runtime: string): FishToken => knownRuntimeToken(runtime) ?? OTHER_TOKEN;
