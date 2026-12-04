import { ProtocolError } from "./errors.ts";

export const TERMINAL_POLICY_SET = "terminal_policy_set";
export const MAX_TERMINAL_POLICY_TTL_MS = 5 * 60_000;

export type TerminalPolicyMode = "account" | "disabled";

export interface TerminalPolicyPreference {
  mode: TerminalPolicyMode;
  revision: number;
}

export interface TerminalPolicySnapshot extends TerminalPolicyPreference {
  localOverride: TerminalPolicyMode | null;
}

export function isTerminalPolicyMode(value: unknown): value is TerminalPolicyMode {
  return value === "account" || value === "disabled";
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function readTerminalPolicy(value: unknown): TerminalPolicySnapshot | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const body = value as Record<string, unknown>;
  const { mode, revision, localOverride } = body;
  if (Object.keys(body).length !== 3 || !["mode", "revision", "localOverride"].every(field => Object.hasOwn(body, field)) ||
      !isTerminalPolicyMode(mode) || !isNonnegativeInteger(revision) ||
      (localOverride !== null && !isTerminalPolicyMode(localOverride))) return;
  return { mode, revision, localOverride };
}

export function parseTerminalPolicySet(body: Record<string, unknown>): {
  mode: TerminalPolicyMode;
  ifRevision: number;
  expiresAt: number;
} {
  const { op, mode, ifRevision, expiresAt } = body;
  if (op !== TERMINAL_POLICY_SET || Object.keys(body).length !== 5 ||
      !["op", "ckpt", "mode", "ifRevision", "expiresAt"].every(field => Object.hasOwn(body, field)) ||
      !isTerminalPolicyMode(mode) || !isNonnegativeInteger(ifRevision) || !isNonnegativeInteger(expiresAt)) {
    throw new ProtocolError("invalid", "Invalid terminal preference command");
  }
  return { mode, ifRevision, expiresAt };
}
