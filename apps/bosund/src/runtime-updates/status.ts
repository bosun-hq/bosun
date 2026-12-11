// What a writer publishes for one installed runtime (protocol §§5.16, 11.5): the offer the gates allow, and a command
// hint only with evidence that the command updates the copy Bosun runs.
import {
  canonicalRuntimeVersion, compareCanonical, readRuntimeUpdate, RUNTIME_UPDATE_TTL_MS,
  type RuntimeUpdate, type RuntimeUpdateHint, type RuntimeUpdateReason, type RuntimeUpdateSourceName,
} from "@bosun/identity";
import type { QuarantineState } from "../adapters/agy/quarantine.ts";
import type { CommandBlock, Detection } from "./detect.ts";
import type { RuntimeUpdateFields, UpdateSource } from "./sources.ts";

export interface CachedLatest {
  latest: string | null;
  okAt: number | null;
  failures: number;
}

export interface StatusInput {
  runtime: string;
  /** The version the runtime row publishes. */
  version: string | null;
  fields: RuntimeUpdateFields;
  detection: Detection;
  eligible: boolean;
  /** Read only when a newer release is offered. */
  block: () => CommandBlock | undefined;
  disabled: boolean;
  cached?: CachedLatest | undefined;
  /** Present for a runtime whose writer can quarantine versions. */
  quarantine?: ((version: string) => QuarantineState) | undefined;
  now: number;
}

const SOURCE_NAMES = { npm_dist_tags: "npm", homebrew_api: "homebrew", none: "none" } as const;

export const sourceName = (row: UpdateSource | undefined): RuntimeUpdateSourceName => row ? SOURCE_NAMES[row.lookup] : "none";

type Offer = { offer: string } | { held: "quarantined" | "below_minimum" | "untested" };

/** The newest version above `installed` that every gate of the runtime allows (§4.2). */
function offered(input: StatusInput, installed: string, latest: string): Offer {
  const { minimum, exactTested } = input.fields.version;
  const blocked = (version: string) =>
    minimum && compareCanonical(version, minimum) < 0 ? "below_minimum" as const
      : input.quarantine && input.quarantine(version) !== "clear" ? "quarantined" as const : undefined;
  if (!exactTested) {
    const held = blocked(latest);
    return held ? { held } : { offer: latest };
  }
  const tested = exactTested.filter(version => canonicalRuntimeVersion(version) !== null &&
    compareCanonical(version, installed) > 0 && compareCanonical(version, latest) <= 0).sort(compareCanonical);
  const offer = tested.findLast(version => !blocked(version));
  if (offer) return { offer };
  return { held: tested.length ? blocked(tested.at(-1)!)! : "untested" };
}

function build(input: StatusInput): RuntimeUpdate | undefined {
  const { fields, detection, now } = input;
  const { kind, row } = detection;
  const docs: RuntimeUpdateHint = fields.docs ? "docs" : "none";
  const unchecked = (reason: RuntimeUpdateReason, hint: RuntimeUpdateHint = docs, route?: UpdateSource): RuntimeUpdate => ({
    v: 1, kind, source: sourceName(route), channel: row?.channel ?? null, status: "unchecked", hint, reason,
  });
  if (kind === "app_bundle") return unchecked("app_managed", "app");
  if (kind === "system_package") return unchecked("system_managed");
  if (kind === "unknown" || !row) return unchecked(detection.reason ?? "no_source");
  if (row.lookup === "none") return unchecked("no_source");
  if (!input.eligible) return unchecked("unknown_source");

  const installed = canonicalRuntimeVersion(input.version);
  const { latest = null, okAt = null, failures = 0 } = input.cached ?? {};
  if (latest === null || okAt === null || now - okAt > RUNTIME_UPDATE_TTL_MS) {
    if (failures > 0 || okAt !== null) return unchecked("check_failed", docs, row);
    if (installed === null) return unchecked("unparsable", docs, row);
    // Nothing has been asked yet: only a setting that already decides the row says something.
    return input.disabled ? unchecked("updates_disabled", "none", row) : undefined;
  }
  if (installed === null) return unchecked("unparsable", docs, row);

  const base = { v: 1 as const, kind, source: sourceName(row), channel: row.channel };
  if (compareCanonical(latest, installed) <= 0) return { ...base, status: "current", latest, hint: "none", checkedAt: okAt };
  const result = offered(input, installed, latest);
  if ("held" in result) return { ...base, status: "held", latest, hint: docs === "docs" ? "docs" : "none", reason: result.held, checkedAt: okAt };

  const newer = (hint: RuntimeUpdateHint, reason?: RuntimeUpdateReason): RuntimeUpdate =>
    ({ ...base, status: "newer", latest, offer: result.offer, hint, ...(reason && { reason }), checkedAt: okAt });
  if (input.disabled) return newer("none", "updates_disabled");
  const block = input.block();
  if (block) return newer("docs", block);
  const gated = !!(fields.version.minimum || fields.version.exactTested || input.quarantine);
  return gated && !row.pinnable ? newer("docs", "unpinnable_gated") : newer("command");
}

/** The `update` object of one row, or nothing: nothing is published that a reader would drop. */
export function runtimeUpdateStatus(input: StatusInput): RuntimeUpdate | undefined {
  const update = build(input);
  return update && readRuntimeUpdate(update, { id: input.runtime, version: input.version }, input.now);
}
