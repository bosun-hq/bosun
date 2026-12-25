import { expect, test } from "bun:test";
import type { ApprovalItem } from "../types.ts";
import { approvalOffers, approvalWire, offeredScopes } from "./approval-offers.ts";

test("offers what the record lists, and nothing wider", () => {
  const claude = { choices: ["approve_once", "approve_session", "decline", "cancel"], scope: ["once", "session", "project", "machine"], native: { provider: "claude" } };
  expect(approvalOffers(claude)).toEqual({ scopes: ["session", "project", "machine"], canStopTurn: true });
  expect(approvalOffers({ ...claude, choices: ["approve_once", "decline"], scope: ["once"] })).toEqual({ onceOnly: true, scopes: [] });
  // A record that lists only one of the two does not allow the session.
  expect(approvalOffers({ choices: ["approve_once", "decline"], scope: ["once", "session"] }).onceOnly).toBe(true);
  const codex = { choices: ["approve_once", "decline"], scope: ["once"], native: { provider: "codex" } };
  expect(approvalOffers(codex).declineNote).toBe("none");
  expect(approvalOffers({ ...codex, action: { declineFeedback: "next_turn" } }).declineNote).toBe("next_turn");
});

test("a rule for the project or the machine is one approval with that scope", () => {
  expect(approvalWire("approve_project")).toEqual({ decision: "approve_once", scope: "project" });
  expect(approvalWire("approve_machine")).toEqual({ decision: "approve_once", scope: "machine" });
  expect(approvalWire("approve_session")).toEqual({ decision: "approve_session", scope: "session" });
  expect(approvalWire("cancel")).toEqual({ decision: "cancel", scope: "once" });
});

test("a source that lists no scopes keeps the session", () => {
  expect(offeredScopes({} as ApprovalItem)).toEqual(["session"]);
  expect(offeredScopes({ onceOnly: true } as ApprovalItem)).toEqual([]);
  expect(offeredScopes({ onceOnly: true, scopes: ["machine"] } as unknown as ApprovalItem)).toEqual(["machine"]);
});
