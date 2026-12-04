// The identity colours of the runtimes in charts (#674): fixed, whatever runtimes a filter or a range leaves.
// The nearest Fish slots to the app's brand colours: Claude Code the orange (fish-6), Codex the blue (fish-1),
// DSH the violet (fish-3). A runtime nobody knows takes the free Fish slots in order (by name, so it is stable),
// then Other. One runtime alone is not the single-series ink: that stays for charts of one generic series.
import { OTHER_TOKEN, type FishToken } from "./palette";

const KNOWN: { match: string; token: FishToken }[] = [
  { match: "Claude", token: "fish-6" },
  { match: "Codex", token: "fish-1" },
  { match: "DSH", token: "fish-3" },
];

/** The slots no known runtime holds, in Fish order. */
const FREE: FishToken[] = ["fish-2", "fish-4", "fish-5", "fish-7", "fish-8"];

/** The fixed colour of a known runtime; null for one the app has no identity for. */
export const knownRuntimeToken = (runtime: string): FishToken | null => KNOWN.find((k) => runtime.includes(k.match))?.token ?? null;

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
