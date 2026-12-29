import { expect, test } from "bun:test";
import type { ApprovalItem } from "../types.ts";
import { approvalOffers, approvalReceipt, approvalWire, offeredScopes } from "./approval-offers.ts";

test("offers what the record lists, and nothing wider", () => {
  const claude = { choices: ["approve_once", "approve_session", "decline", "cancel"], scope: ["once", "session", "project", "machine"], native: { provider: "claude" } };
  expect(approvalOffers(claude)).toEqual({ scopes: ["session", "project", "machine"], canStopTurn: true });
  expect(approvalOffers({ ...claude, choices: ["approve_once", "decline"], scope: ["once"] })).toEqual({ onceOnly: true, scopes: [] });
  // A record that lists only one of the two does not allow the session.
  expect(approvalOffers({ choices: ["approve_once", "decline"], scope: ["once", "session"] }).onceOnly).toBe(true);
  for (const provider of ["codex", "agy"]) {
    const card = { choices: ["approve_once", "decline"], scope: ["once"], native: { provider } };
    // An earlier machine would drop the words of Antigravity, so the card has no field for them.
    expect(approvalOffers(card).declineNote).toBe("none");
    expect(approvalOffers({ ...card, action: { declineFeedback: "next_turn" } }).declineNote).toBe("next_turn");
  }
});

test("a rule for the project or the machine is one approval with that scope", () => {
  expect(approvalWire("approve_project")).toEqual({ decision: "approve_once", scope: "project" });
  expect(approvalWire("approve_machine")).toEqual({ decision: "approve_once", scope: "machine" });
  expect(approvalWire("approve_session")).toEqual({ decision: "approve_session", scope: "session" });
  expect(approvalWire("cancel")).toEqual({ decision: "cancel", scope: "once" });
});

test("a decision names who made it and the rule that the machine keeps for it", () => {
  const about = { ts: 1, machine: "Mac mini", nameOf: (id: string) => (id === "dev_1" ? "iPhone" : undefined) };
  expect(approvalReceipt({ decision: "approve_once", by: "dev_1", at: 9, rule: "exact_1" }, about)).toEqual({ decision: "approve_once", by: "iPhone", at: 9, signaturePreview: "", rule: "exact_1" });
  expect(approvalReceipt({ decision: "approve_once", by: "policy" }, about)?.by).toBe("策略");
  expect(approvalReceipt({ decision: "cancel" }, about)).toBeUndefined();
  expect(approvalReceipt(undefined, about)).toBeUndefined();
});

test("a source that lists no scopes keeps the session", () => {
  expect(offeredScopes({} as ApprovalItem)).toEqual(["session"]);
  expect(offeredScopes({ onceOnly: true } as ApprovalItem)).toEqual([]);
  expect(offeredScopes({ onceOnly: true, scopes: ["machine"] } as unknown as ApprovalItem)).toEqual(["machine"]);
});
