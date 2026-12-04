// Approval binding (protocol §3.3 approval_request, §5.3). Runtime-neutral: both adapters use it.
import { canonicalBytes, sha256 } from "@bosun/crypto";
import { b64u } from "@bosun/protocol";

export interface BindInput {
  request: string;
  type: "command" | "file_change" | "permissions" | "tool" | "network";
  action: unknown;
  choices: readonly string[];
  scope: readonly string[];
  native: unknown;
  runtimeGen: string;
}

/** `b64url(sha256(canonical({request, type, action, choices, scope, native, runtimeGen})))`. */
export function computeBind(input: BindInput): string {
  const { request, type, action, choices, scope, native, runtimeGen } = input;
  return b64u(sha256(canonicalBytes({ request, type, action, choices, scope, native, runtimeGen })));
}

/** `question` bind: `b64url(sha256(canonical({request, questions, runtimeGen})))` (protocol §3.3, §8.3). */
export function computeQuestionBind(input: { request: string; questions: unknown; runtimeGen: string }): string {
  const { request, questions, runtimeGen } = input;
  return b64u(sha256(canonicalBytes({ request, questions, runtimeGen })));
}

/**
 * `plan_review` bind: `b64url(sha256(canonical({request, planHash, modes, runtimeGen})))` (protocol §3.3,
 * #99). The offered modes are bound, so an approval cannot be replayed onto a wider offer.
 */
export function computePlanBind(input: { request: string; planHash: string; modes: readonly string[]; runtimeGen: string }): string {
  const { request, planHash, modes, runtimeGen } = input;
  return b64u(sha256(canonicalBytes({ request, planHash, modes, runtimeGen })));
}

/** `plan_review.data.planHash`: `b64url(sha256(utf8(markdown)))`. */
export function planHash(markdown: string): string {
  return sha256B64u(markdown);
}

/** `b64url(sha256(utf8(text)))`, e.g. `diffSha256` in a `file_change` approval action. */
export function sha256B64u(text: string): string {
  return b64u(sha256(new TextEncoder().encode(text)));
}

/**
 * Normalize an SDK payload into a plain JSON value so it can be JCS-encoded: drops `undefined`,
 * turns class instances into plain objects and integers beyond 2^53 into strings (protocol §2).
 */
export function jsonValue(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, v: unknown) => {
      if (typeof v === "bigint") return v.toString();
      if (typeof v === "number" && Number.isInteger(v) && !Number.isSafeInteger(v)) return String(v);
      return v;
    }) ?? "null",
  );
}

/** Constant-shape comparison of two base64url strings. */
export function sameBind(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
