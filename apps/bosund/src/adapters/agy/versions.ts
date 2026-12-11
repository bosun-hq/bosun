// The Antigravity CLI versions this release runs (protocol §10.5): any reported version `x.y.z` at or above the
// minimum, the version the published conformance run covered. A lower version is outdated; an unparsable or missing
// one cannot run either. `initialize.agentInfo.version` is the authoritative report; `agy --version` only lets
// discovery stop early for a parsable lower version or a quarantined one.
import { versionSupport as support, type QuarantineClear } from "../managed-acp/versions.ts";

export { parseVersion, VERSION_GRAMMAR, type QuarantineClear } from "../managed-acp/versions.ts";

/** The oldest reported version this release runs. */
export const AGY_MINIMUM_VERSION = "1.5.25";

/**
 * Raised whenever this release changes how it mediates the CLI. A quarantine record keeps the revision it was found
 * under, so a later release can clear the records it supersedes (`AGY_QUARANTINE_CLEARS`).
 */
export const AGY_MEDIATION_REVISION = 1;

/** Quarantine records this release supersedes. Empty: no record is cleared. */
export const AGY_QUARANTINE_CLEARS: readonly QuarantineClear[] = Object.freeze([]);

/**
 * The exact reported versions whose questions are relayed (§10.5, Questions). A release adds one only with a recorded
 * passing run of Bosun's conformance kit for it. Empty: no version is relayed.
 */
export const AGY_QUESTION_VERSIONS: readonly string[] = Object.freeze([]);

/**
 * Whether the kit showed, on a supported version, that an ordinary message runs a normal turn after `ask_question` ended a
 * turn unanswered. Until it did, an unshown question is a tool call without its input, never a follow-up.
 */
export const AGY_FOLLOW_UPS_VERIFIED = false;

/** Whether a reported version may run: `supported`, `outdated` (below the minimum) or `unparsable`. */
export function versionSupport(version: unknown): "supported" | "outdated" | "unparsable" {
  return support(version, AGY_MINIMUM_VERSION);
}
