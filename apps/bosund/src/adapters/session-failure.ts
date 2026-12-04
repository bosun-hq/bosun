import type { SessionFailure } from "./types.ts";

/** Recognize provider session diagnostics at a boundary known to precede execution. */
export function classifySessionFailure(message: string, status?: unknown): SessionFailure | undefined {
  if (status === 401 || status === 403 || status === 408 || status === 429 ||
      (typeof status === "number" && status >= 500)) return;
  for (const line of message.split("\n")) {
    const detail = line.trim().replace(/^(?:error|api error(?: \d+)?):\s*/i, "");
    if (/^(?:unknown (?:thread|session)|(?:thread|session) not found|no (?:rollout|conversation|session) found|no such (?:thread|session)|corrupt (?:rollout|session)|incompatible session|(?:cannot|failed to|unable to) resume (?:the |this )?(?:conversation|session|thread)|(?:session|thread) (?:cannot be resumed|is corrupt|is incompatible))\b/i.test(detail)) return "resume_failed";
    if (/^(?:(?:thread|session|conversation) history (?:exceeds|too large|is too large)|resume history exceeds|context window exceeded)\b/i.test(detail)) return "session_size";
    if (/^(?:cannot (?:change|switch) model in (?:an existing|this) (?:thread|session)|in-session model change is unsupported)\b/i.test(detail)) return "model_changed";
  }
}

export function nearContextLimit(used: number | undefined, size: number | undefined): boolean {
  return typeof used === "number" && typeof size === "number" && size > 0 && used >= size * 0.9;
}

export function ambiguousModelResume(message: string): boolean {
  return /\b(?:the )?model (?:[^\n]{1,160} )?may not exist or you may not have access\b/i.test(message);
}
