import type { ApprovalDecision, ApprovalItem, ApprovalScopeName } from "../types.ts";

const SCOPES: readonly ApprovalScopeName[] = ["session", "project", "machine"];

const texts = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined;

/** What the request lets the person answer besides 批准一次, read from the machine's record. */
export function approvalOffers(data: Record<string, unknown>): Pick<ApprovalItem, "onceOnly" | "scopes" | "canStopTurn" | "declineNote"> {
  const choices = texts(data.choices);
  const listed = texts(data.scope);
  const session = (choices === undefined || choices.includes("approve_session")) && listed?.includes("session") !== false;
  const scopes = SCOPES.filter(scope => (scope === "session" ? session : listed?.includes(scope) === true));
  const native = data.native as { provider?: unknown } | null | undefined;
  const action = data.action as { declineFeedback?: unknown } | null | undefined;
  return {
    ...(session ? {} : { onceOnly: true }),
    scopes,
    ...(choices?.includes("cancel") ? { canStopTurn: true as const } : {}),
    // Codex takes words only for some requests, and then as the next message.
    ...(native?.provider !== "codex" ? {} : { declineNote: action?.declineFeedback === "next_turn" ? "next_turn" as const : "none" as const }),
  };
}

/** The decision and the scope of the signed command. */
export function approvalWire(decision: ApprovalDecision): { decision: string; scope: string } {
  switch (decision) {
    case "approve_session": return { decision, scope: "session" };
    case "approve_project": return { decision: "approve_once", scope: "project" };
    case "approve_machine": return { decision: "approve_once", scope: "machine" };
    default: return { decision, scope: "once" };
  }
}

/** The scopes that the card can offer. A source that lists none allows the session, unless the request is once only. */
export const offeredScopes = (item: ApprovalItem): readonly ApprovalScopeName[] =>
  item.onceOnly && !item.scopes?.length ? [] : item.scopes ?? ["session"];
