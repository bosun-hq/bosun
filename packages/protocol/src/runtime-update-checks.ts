// §5.16 runtime CLI update checks: the per-machine setting, as discovery advertises it and as a client changes it.
import { canonicalBytes } from "@bosun/crypto";
import { ProtocolError } from "./errors.ts";
import { isPolicyRevision } from "./task-policy.ts";

export const RUNTIME_UPDATE_CHECKS_SET = "runtime_update_checks_set";
export const MAX_RUNTIME_UPDATE_CHECKS_TTL_MS = 60_000;
export const MAX_RUNTIME_UPDATE_CHECKS_BYTES = 96;

/** The top-level `runtimeUpdateChecks` of §11.5. Checks are effective only with `enabled` and without `localOff`. */
export interface RuntimeUpdateChecksSnapshot {
  v: 1;
  enabled: boolean;
  revision: number;
  /** The machine's operator turned checks off in `config.json`; a client command never changes it. */
  localOff: boolean;
}

/** Read a parsed discovery extension: closed, every key required. */
export function readRuntimeUpdateChecks(value: unknown): RuntimeUpdateChecksSnapshot | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return;
  const fields = ["v", "enabled", "revision", "localOff"];
  if (Object.keys(value).length !== fields.length || !fields.every(field => Object.hasOwn(value, field))) return;
  const { v, enabled, revision, localOff } = value as Record<string, unknown>;
  if (v !== 1 || typeof enabled !== "boolean" || !isPolicyRevision(revision) || typeof localOff !== "boolean" ||
      canonicalBytes(value).byteLength > MAX_RUNTIME_UPDATE_CHECKS_BYTES) return;
  return { v, enabled, revision, localOff };
}

export function parseRuntimeUpdateChecksSet(body: Record<string, unknown>): {
  enabled: boolean;
  ifRevision: number;
  expiresAt: number;
} {
  const { op, enabled, ifRevision, expiresAt } = body;
  if (op !== RUNTIME_UPDATE_CHECKS_SET || Object.keys(body).length !== 5 ||
      !["op", "ckpt", "enabled", "ifRevision", "expiresAt"].every(field => Object.hasOwn(body, field)) ||
      typeof enabled !== "boolean" || !isPolicyRevision(ifRevision) ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) {
    throw new ProtocolError("invalid", "Invalid runtime update check command");
  }
  return { enabled, ifRevision, expiresAt };
}
