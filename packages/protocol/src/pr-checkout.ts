import { isPrDiffTarget, type PrDiffTarget } from "./pr-diff.ts";
import { ProtocolError } from "./validate.ts";

export const PR_CHECKOUT = "pr.checkout";
export const PR_CHECKOUT_REQUEST_MS = 60_000;
export const PR_CHECKOUT_TTL_MS = 90_000;
export const PR_CHECKOUT_REFUSAL_DETAILS = ["partial_clone", "sparse_checkout", "git_filter", "unsupported_config"] as const;
export type PrCheckoutRefusalDetail = (typeof PR_CHECKOUT_REFUSAL_DETAILS)[number];

export type PrCheckoutRequest = PrDiffTarget & {
  op: typeof PR_CHECKOUT;
  thread: string;
  origin: "user";
  expiresAt: number;
  refusalDetails?: true;
};
export type PrCheckoutResult = { repo: string; number: number; headSha: string };

const threadId = /^thr_[a-z2-7]{26}$/;
const wireId = /^[A-Za-z0-9_.:-]{1,128}$/;
const detailToken = /^[a-z][a-z0-9_]{0,31}$/;
const refusal = new Set([
  "invalid", "unsupported_op", "not_client", "expired", "unknown_project", "read_only_thread", "not_found",
  "busy", "conflict", "stale", "unavailable", "gh_missing", "gh_not_logged_in", "github_no_access",
  "missing_checkpoint", "list_behind", "wrong_account", "fork",
]);

function fail(): never {
  throw new ProtocolError("invalid", "Invalid PR checkout message");
}

function exact(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

/** The identity layer checks the common checkpoint before parsing an incoming operation. */
export function parsePrCheckoutRequest(body: Record<string, unknown>): PrCheckoutRequest {
  const { op, thread, origin, expiresAt, refusalDetails } = body;
  const fields = ["op", "thread", "repo", "number", "expectedHeadSha", "origin", "expiresAt"];
  if (Object.hasOwn(body, "refusalDetails")) {
    if (refusalDetails !== true) return fail();
    fields.push("refusalDetails");
  }
  if (op !== PR_CHECKOUT || !exact(body, fields) ||
      typeof thread !== "string" || !threadId.test(thread) || origin !== "user" ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt < 0 ||
      !isPrDiffTarget(body)) return fail();
  return { op, thread, repo: body.repo, number: body.number, expectedHeadSha: body.expectedHeadSha, origin, expiresAt,
    ...(refusalDetails === true && { refusalDetails }) };
}

export function parsePrCheckoutResult(value: unknown): PrCheckoutResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  const body = value as Record<string, unknown>;
  const { repo, number, headSha } = body;
  if (!exact(body, ["repo", "number", "headSha"]) || !isPrDiffTarget({ repo, number, expectedHeadSha: headSha })) return fail();
  return { repo: repo as string, number: number as number, headSha: headSha as string };
}

export function parsePrCheckoutReply(body: Record<string, unknown>, thread?: string, refusalDetails?: true) {
  const { op, at, replyTo, outcome, disposition, reason, detail } = body;
  const common = ["op", "replyTo", "outcome", "at", "ckpt"];
  if (op !== "command_result" || typeof at !== "number" || !Number.isSafeInteger(at) || at < 0 ||
      typeof replyTo !== "string" || !wireId.test(replyTo)) return fail();
  const matchesThread = typeof thread === "string" && threadId.test(thread) && thread === body.thread;
  if (outcome === "accepted" && disposition === "applied" && matchesThread &&
      exact(body, [...common, "disposition", "thread", "prCheckout"])) {
    return { replyTo, at, outcome, disposition, thread, prCheckout: parsePrCheckoutResult(body.prCheckout) } as const;
  }
  if (outcome === "rejected" && typeof reason === "string" && refusal.has(reason)) {
    const result = { replyTo, at, outcome, reason } as const;
    const fields = [...common, "reason"];
    if (exact(body, fields)) return result;
    if (refusalDetails === true && reason === "unavailable" && exact(body, [...fields, "detail"]) &&
        typeof detail === "string" && detailToken.test(detail)) {
      const known = PR_CHECKOUT_REFUSAL_DETAILS.find(value => value === detail);
      return known ? { ...result, detail: known } : result;
    }
  }
  if (outcome === "indeterminate" && reason === "delivery_unknown" && matchesThread &&
      exact(body, [...common, "reason", "thread"])) {
    return { replyTo, at, outcome, reason, thread } as const;
  }
  return fail();
}
