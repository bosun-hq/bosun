/** Why a command to a machine did not do what it should. `code` is the machine's own reason when it gave one. */
export type CommandFailure = { kind: "refused"; code: string } | { kind: "not_sent"; code: string } | { kind: "unknown" };

/** Raised before anything leaves this device. */
const NOT_SENT: ReadonlySet<string> = new Set(["offline", "not_ready", "target_offline", "not_sent", "mailbox_full", "too_large", "closed", "fork_paused"]);
/** No answer: the machine may have done it. */
const UNANSWERED: ReadonlySet<string> = new Set(["timeout", "delivery_unknown", "internal", "unauthorized"]);

export function commandFailure(error: unknown): CommandFailure {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (typeof code !== "string" || UNANSWERED.has(code)) return { kind: "unknown" };
  return { kind: NOT_SENT.has(code) ? "not_sent" : "refused", code };
}
