import { parseAnyRetryAction, parseTaskRetry, retryActionDigest } from "@bosun/protocol";
import type { PermissionMode } from "../types.ts";

/** What a `task_retry` signs: the digest of the exact action that the parent's machine put on the card. */
export interface RetryOffer {
  action: string;
  mode: PermissionMode;
  used: number;
  limit: number;
}

/** The card's offer to run an ended subtask again. Without a readable one its machine would refuse. */
export function readRetryOffer(value: unknown): RetryOffer | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { action, ...rest } = value as Record<string, unknown>;
  try {
    const parsed = parseAnyRetryAction(action);
    // `parseTaskRetry` knows only the first version of the action.
    const { used, limit, mode } = parseTaskRetry({ ...rest, action: parsed.v === 2 ? firstVersion(parsed) : parsed });
    return { action: retryActionDigest(parsed), mode, used, limit };
  } catch {
    return undefined;
  }
}

function firstVersion({ profile: _, ...action }: Extract<ReturnType<typeof parseAnyRetryAction>, { v: 2 }>) {
  return { ...action, v: 1, orchestrationVersion: 1 };
}
