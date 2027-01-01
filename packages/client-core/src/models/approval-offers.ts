import { isProfileRuntime } from "@bosun/protocol";
import type { ApprovalDecision, ApprovalItem, ApprovalReceipt, ApprovalScopeName } from "../types.ts";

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
    // Codex and the agents with a profile take only a choice. Where the machine can, it sends the words as the next message.
    ...(native?.provider !== "codex" && !isProfileRuntime(native?.provider) ? {} : { declineNote: action?.declineFeedback === "next_turn" ? "next_turn" as const : "none" as const }),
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

/** What the machine recorded about the decision, or nothing when no person or policy made one. */
export function approvalReceipt(resolution: unknown, about: { bind?: unknown; ts: number; machine: string; nameOf: ((device: string) => string | undefined) | undefined }): ApprovalReceipt | undefined {
  if (!resolution || typeof resolution !== "object") return undefined;
  const { decision, by, at, feedback, rule } = resolution as Record<string, unknown>;
  if (decision !== "approve_once" && decision !== "approve_session" && decision !== "decline") return undefined;
  return {
    decision,
    by: by === "policy" ? "策略" : typeof by === "string" ? about.nameOf?.(by) ?? "另一台设备" : about.machine,
    at: typeof at === "number" ? at : about.ts,
    signaturePreview: typeof about.bind === "string" ? about.bind.slice(0, 12) : "",
    ...(typeof feedback === "string" && feedback ? { feedback } : {}),
    ...(typeof rule === "string" ? { rule } : {}),
  };
}

/** The scopes that the card can offer. A source that lists none allows the session, unless the request is once only. */
export const offeredScopes = (item: ApprovalItem): readonly ApprovalScopeName[] =>
  item.onceOnly && !item.scopes?.length ? [] : item.scopes ?? ["session"];
