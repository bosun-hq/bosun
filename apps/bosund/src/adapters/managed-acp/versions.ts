// The version rule of a managed ACP runtime (protocol §10.5): any reported version `x.y.z` at or above the runtime's
// minimum runs. A lower version is outdated; an unparsable or missing one cannot run either.

import { CANONICAL_VERSION } from "@bosun/identity";

/** A writer release clears every saved quarantine of `version` whose revision is at most `revision`. */
export interface QuarantineClear {
  version: string;
  revision: number;
}

type Triple = readonly [number, number, number];

/**
 * The one version grammar of these runtimes: `x.y.z`, each component `0` or a number of at most 8 digits without a
 * leading zero. Nothing else parses: no prefix, suffix, pre-release or build tag. A parsable version is its own
 * canonical string, which is how quarantine records are keyed.
 */
export const VERSION_GRAMMAR = CANONICAL_VERSION;

/** `x.y.z` as numbers; undefined for anything else. */
export function parseVersion(version: unknown): Triple | undefined {
  if (typeof version !== "string") return;
  const match = VERSION_GRAMMAR.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** Whether a reported version may run against `minimum`: `supported`, `outdated` (below it) or `unparsable`. */
export function versionSupport(version: unknown, minimum: string): "supported" | "outdated" | "unparsable" {
  const reported = parseVersion(version);
  if (!reported) return "unparsable";
  const lowest = parseVersion(minimum);
  if (!lowest) throw new Error(`invalid minimum version: ${minimum}`);
  for (let index = 0; index < 3; index++) {
    if (reported[index]! !== lowest[index]!) return reported[index]! > lowest[index]! ? "supported" : "outdated";
  }
  return "supported";
}
