// §11.5 `runtimes[].update`: what a writer learned about a newer release of an installed runtime CLI (§5.16). The object is
// closed; a reader keeps it only whole and legal, and expires it by its own clock.
import { canonicalBytes } from "@bosun/crypto";

/** The one strict version grammar: `x.y.z`, each part `0` or at most 8 digits without a leading zero. Nothing else parses. */
export const CANONICAL_VERSION = /^(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})$/;

export function canonicalRuntimeVersion(value: unknown): string | null {
  return typeof value === "string" && CANONICAL_VERSION.test(value) ? value : null;
}

/** Numeric comparison of two canonical versions, component by component. */
export function compareCanonical(a: string, b: string): number {
  const left = a.split("."), right = b.split(".");
  for (let index = 0; index < 3; index++) {
    const difference = Number(left[index]) - Number(right[index]);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

export const RUNTIME_UPDATE_KINDS = ["native", "npm_global", "homebrew", "app_bundle", "system_package", "unknown"] as const;
const SOURCES = ["npm", "homebrew", "none"] as const;
const CHANNELS = ["latest", "stable", null] as const;
const STATUSES = ["current", "newer", "held", "unchecked"] as const;
const HINTS = ["command", "docs", "app", "none"] as const;
export const RUNTIME_UPDATE_REASONS = [
  "quarantined", "below_minimum", "untested", "unknown_source", "no_source", "ambiguous_copy", "version_managed",
  "needs_elevation", "manager_unverified", "unpinnable_gated", "app_managed", "system_managed", "updates_disabled",
  "check_failed", "unparsable",
] as const;

export type RuntimeUpdateKind = typeof RUNTIME_UPDATE_KINDS[number];
export type RuntimeUpdateSourceName = typeof SOURCES[number];
export type RuntimeUpdateChannel = typeof CHANNELS[number];
export type RuntimeUpdateStatus = typeof STATUSES[number];
export type RuntimeUpdateHint = typeof HINTS[number];
export type RuntimeUpdateReason = typeof RUNTIME_UPDATE_REASONS[number];

export interface RuntimeUpdate {
  v: 1;
  kind: RuntimeUpdateKind;
  source: RuntimeUpdateSourceName;
  channel: RuntimeUpdateChannel;
  status: RuntimeUpdateStatus;
  latest?: string;
  offer?: string;
  hint: RuntimeUpdateHint;
  reason?: RuntimeUpdateReason;
  /** When the source reported `latest`. */
  checkedAt?: number;
}

export const MAX_RUNTIME_UPDATE_BYTES = 256;
export const RUNTIME_UPDATE_TTL_MS = 7 * 24 * 60 * 60_000;
export const RUNTIME_UPDATE_SKEW_MS = 5 * 60_000;
/** The reader's own copy of the Antigravity minimum (§10.5): no offer below it is accepted. */
export const AGY_UPDATE_MINIMUM_VERSION = "1.5.25";
/** `CLAUDE_MINIMUM_VERSION` of the daemon. */
export const CLAUDE_MINIMUM_VERSION = "2.1.38";
/** The runtimes with a vendor install and update page, which an expired command falls back to. */
export const RUNTIME_UPDATE_DOCS_RUNTIMES: ReadonlySet<string> = new Set([
  "claude", "agy", "cursor", "opencode", "grok", "kiro", "pi", "muse", "fx", "devin",
]);

const FIELDS = new Set(["v", "kind", "source", "channel", "status", "latest", "offer", "hint", "reason", "checkedAt"]);
const NEWER_DOCS = ["ambiguous_copy", "needs_elevation", "manager_unverified", "unpinnable_gated"];
const HELD = ["quarantined", "below_minimum", "untested"];
const UNCHECKED = [
  "unknown_source", "no_source", "version_managed", "ambiguous_copy", "needs_elevation", "app_managed", "system_managed",
  "check_failed", "unparsable", "updates_disabled",
];

const among = <T>(values: readonly T[], value: unknown): value is T => (values as readonly unknown[]).includes(value);

/** §11.5's table of legal combinations. `version` is the row's installed version. */
function legal(update: RuntimeUpdate, id: string, version: string | null): boolean {
  const { kind, source, status, latest, offer, hint, reason, checkedAt } = update;
  if (hint === "app" && kind !== "app_bundle") return false;
  if (hint === "command" && kind !== "native" && kind !== "npm_global" && kind !== "homebrew") return false;
  if (status === "unchecked") {
    return latest === undefined && offer === undefined && checkedAt === undefined &&
      (hint === "docs" || hint === "app" || hint === "none") && reason !== undefined && UNCHECKED.includes(reason);
  }
  const installed = canonicalRuntimeVersion(version);
  if (source === "none" || latest === undefined || checkedAt === undefined || installed === null) return false;
  if (status === "current") {
    return offer === undefined && hint === "none" && reason === undefined && compareCanonical(latest, installed) <= 0;
  }
  if (status === "held") {
    return offer === undefined && (hint === "none" || hint === "docs") && reason !== undefined && HELD.includes(reason) &&
      compareCanonical(latest, installed) > 0;
  }
  if (offer === undefined || compareCanonical(offer, installed) <= 0 || compareCanonical(offer, latest) > 0) return false;
  if (id === "agy" && compareCanonical(offer, AGY_UPDATE_MINIMUM_VERSION) < 0) return false;
  if (hint === "command") return reason === undefined;
  if (hint === "docs") return reason !== undefined && NEWER_DOCS.includes(reason);
  return hint === "none" && reason === "updates_disabled";
}

/** The object once its result can no longer be trusted: no version, no command. */
function checkFailed(update: RuntimeUpdate, id: string): RuntimeUpdate {
  const { kind, source, channel, hint } = update;
  return {
    v: 1, kind, source, channel, status: "unchecked",
    hint: hint === "command" ? RUNTIME_UPDATE_DOCS_RUNTIMES.has(id) ? "docs" : "none" : hint,
    reason: "check_failed",
  };
}

/**
 * Read one row's `update`: dropped as a whole (the row survives) for an unknown key, a wrong type, another `v`, an illegal
 * combination, a version that is not canonical or compares wrongly with the row's, or more than 256 canonical bytes. A
 * `checkedAt` ahead of the inventory's own `at` by more than the skew bound reads as a failed check.
 */
export function readRuntimeUpdate(raw: unknown, row: { id: string; version: string | null }, at?: number): RuntimeUpdate | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return;
  if (Object.keys(raw).some(key => !FIELDS.has(key))) return;
  const { v, kind, source, channel, status, latest, offer, hint, reason, checkedAt } = raw as Record<string, unknown>;
  if (v !== 1 || !among(RUNTIME_UPDATE_KINDS, kind) || !among(SOURCES, source) || !among(CHANNELS, channel) ||
      !among(STATUSES, status) || !among(HINTS, hint)) return;
  if (Object.hasOwn(raw, "latest") && canonicalRuntimeVersion(latest) === null) return;
  if (Object.hasOwn(raw, "offer") && canonicalRuntimeVersion(offer) === null) return;
  if (Object.hasOwn(raw, "reason") && !among(RUNTIME_UPDATE_REASONS, reason)) return;
  if (Object.hasOwn(raw, "checkedAt") && !(typeof checkedAt === "number" && Number.isSafeInteger(checkedAt) && checkedAt >= 0)) return;
  const update: RuntimeUpdate = {
    v: 1, kind, source, channel, status, hint,
    ...(latest !== undefined && { latest: latest as string }), ...(offer !== undefined && { offer: offer as string }),
    ...(reason !== undefined && { reason: reason as RuntimeUpdateReason }),
    ...(checkedAt !== undefined && { checkedAt: checkedAt as number }),
  };
  if (!legal(update, row.id, row.version) || canonicalBytes(update).byteLength > MAX_RUNTIME_UPDATE_BYTES) return;
  return at !== undefined && update.checkedAt !== undefined && update.checkedAt > at + RUNTIME_UPDATE_SKEW_MS
    ? checkFailed(update, row.id) : update;
}

/**
 * The object as it reads at `now`, and the instant it stops reading that way. A result older than 7 days, or from more
 * than the skew bound ahead of this clock, shows no version and no command. A view with `expiresAt` must be read again
 * then, whether or not a new inventory arrived.
 */
export function runtimeUpdateView(update: RuntimeUpdate, id: string, now: number): { update: RuntimeUpdate; expiresAt?: number } {
  const { checkedAt } = update;
  if (checkedAt === undefined) return { update };
  if (checkedAt > now + RUNTIME_UPDATE_SKEW_MS || now > checkedAt + RUNTIME_UPDATE_TTL_MS) return { update: checkFailed(update, id) };
  return { update, expiresAt: checkedAt + RUNTIME_UPDATE_TTL_MS + 1 };
}
