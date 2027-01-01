import { ProtocolError } from "./errors.ts";
import { isPolicyRevision } from "./task-policy.ts";

export const RUNTIME_BILLING_SET = "runtime_billing_set";
/** Signs Codex or Claude Code in on a machine (§5.19). */
export const RUNTIME_SIGN_IN = "runtime_sign_in";
export const MAX_RUNTIME_BILLING_TTL_MS = 60_000;
export const RUNTIME_BILLING_RUNTIMES = ["claude", "codex"] as const;

export type RuntimeBillingRuntime = typeof RUNTIME_BILLING_RUNTIMES[number];
export type RuntimeBillingMode = "subscription" | "api_key";

export interface RuntimeBillingPreference {
  mode: RuntimeBillingMode;
  revision: number;
}

export interface RuntimeBillingRuntimeSnapshot extends RuntimeBillingPreference {
  apiKeyAvailable: boolean;
}

export type RuntimeBillingSnapshot = { v: 1 } & Partial<Record<RuntimeBillingRuntime, RuntimeBillingRuntimeSnapshot>>;

export function isRuntimeBillingMode(value: unknown): value is RuntimeBillingMode {
  return value === "subscription" || value === "api_key";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readRuntime(value: unknown): RuntimeBillingRuntimeSnapshot | undefined {
  if (!isObject(value) || Object.keys(value).length !== 3 ||
      !["mode", "revision", "apiKeyAvailable"].every(field => Object.hasOwn(value, field))) return;
  const { mode, revision, apiKeyAvailable } = value;
  if (!isRuntimeBillingMode(mode) || !isPolicyRevision(revision) || typeof apiKeyAvailable !== "boolean") return;
  return { mode, revision, apiKeyAvailable };
}

/** Read a parsed discovery extension. Raw duplicate keys are checked by the envelope reader. */
export function readRuntimeBilling(value: unknown): RuntimeBillingSnapshot | undefined {
  if (!isObject(value) || !Object.hasOwn(value, "v") || value.v !== 1) return;
  const snapshot: RuntimeBillingSnapshot = { v: 1 };
  for (const runtime of RUNTIME_BILLING_RUNTIMES) {
    const entry = Object.hasOwn(value, runtime) ? readRuntime(value[runtime]) : undefined;
    if (entry) snapshot[runtime] = entry;
  }
  return snapshot.claude || snapshot.codex ? snapshot : undefined;
}

export function parseRuntimeBillingSet(body: Record<string, unknown>): {
  runtime: RuntimeBillingRuntime;
  mode: RuntimeBillingMode;
  ifRevision: number;
  expiresAt: number;
} {
  const { op, runtime, mode, ifRevision, expiresAt } = body;
  if (op !== RUNTIME_BILLING_SET || Object.keys(body).length !== 6 ||
      !["op", "ckpt", "runtime", "mode", "ifRevision", "expiresAt"].every(field => Object.hasOwn(body, field)) ||
      (runtime !== "claude" && runtime !== "codex") || !isRuntimeBillingMode(mode) ||
      !isPolicyRevision(ifRevision) || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) {
    throw new ProtocolError("invalid", "Invalid runtime billing command");
  }
  return { runtime, mode, ifRevision, expiresAt };
}
