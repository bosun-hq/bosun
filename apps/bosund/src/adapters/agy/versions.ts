// The Antigravity CLI versions this release runs (protocol §10.5): any reported version `x.y.z` at or above the
// minimum, the version the published conformance run covered. A lower version is outdated; an unparsable or missing
// one cannot run either. `initialize.agentInfo.version` is the authoritative report; `agy --version` only lets
// discovery stop early for a parsable lower version or a quarantined one.

import { CANONICAL_VERSION } from "@bosun/identity";

/** The oldest reported version this release runs. */
export const AGY_MINIMUM_VERSION = "1.5.25";

/**
 * Raised whenever this release changes how it mediates the CLI. A quarantine record keeps the revision it was found
 * under, so a later release can clear the records it supersedes (`AGY_QUARANTINE_CLEARS`).
 */
export const AGY_MEDIATION_REVISION = 1;

/** A writer release clears every saved quarantine of `version` whose revision is at most `revision`. */
export interface QuarantineClear {
  version: string;
  revision: number;
}

/** Quarantine records this release supersedes. Empty: no record is cleared. */
export const AGY_QUARANTINE_CLEARS: readonly QuarantineClear[] = Object.freeze([]);

type Triple = readonly [number, number, number];

/**
 * The one version grammar of this runtime: `x.y.z`, each component `0` or a number of at most 8 digits without a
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

/** Whether a reported version may run: `supported`, `outdated` (below the minimum) or `unparsable`. */
export function versionSupport(version: unknown): "supported" | "outdated" | "unparsable" {
  const reported = parseVersion(version);
  if (!reported) return "unparsable";
  const minimum = parseVersion(AGY_MINIMUM_VERSION)!;
  for (let index = 0; index < 3; index++) {
    if (reported[index]! !== minimum[index]!) return reported[index]! > minimum[index]! ? "supported" : "outdated";
  }
  return "supported";
}
