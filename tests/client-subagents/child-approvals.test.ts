// What a read-only child session may still decide (#302, hard rules 3 and 4): its own pending approval or plan review, only when
// the source says so, only for a real child with a live writer, and for the one request only (§5.3: neither remembered scope
// carries into child threads). Pure data, so the root `bun test` covers it.
import { describe, expect, test } from "bun:test";
import { durableDecision, durableChoices, offeredScopes, onceOnly } from "../../apps/client/src/data/approval-confirm";
import { approvalReadOnlyOf, childApprovalsDecidable, readOnlyChildOf, threadReadOnly } from "../../apps/client/src/data/child-approvals";
import { timelineItem } from "../../apps/client/src/data/record-view";
import type { ApprovalItem } from "../../apps/client/src/data/types";

const live = { readOnlySubtasks: true, canDecideChildApproval: true };
const child = { parentThreadId: "thr_parent" };
const root = {};

describe("which thread decides its approvals", () => {
  test("a child decides its own approval only when the source says it can", () => {
    expect(childApprovalsDecidable(live, child)).toBe(true);
    expect(approvalReadOnlyOf(live, child)).toBe(false);
    expect(threadReadOnly(live, child)).toBe(true); // everything else in the child stays read-only
    expect(childApprovalsDecidable({ readOnlySubtasks: true }, child)).toBe(false);
    expect(childApprovalsDecidable({ readOnlySubtasks: true, canDecideChildApproval: false }, child)).toBe(false);
    expect(approvalReadOnlyOf({ readOnlySubtasks: true }, child)).toBe(true);
  });

  test("a revoked or imported child is not decidable", () => {
    expect(childApprovalsDecidable(live, { ...child, writerRevoked: true })).toBe(false);
    expect(approvalReadOnlyOf(live, { ...child, writerRevoked: true })).toBe(true);
    expect(childApprovalsDecidable(live, { ...child, imported: null })).toBe(false);
    expect(approvalReadOnlyOf(live, { ...child, imported: null })).toBe(true);
  });

  test("a read-only source decides nothing, child or not", () => {
    expect(childApprovalsDecidable({ ...live, readOnly: true }, child)).toBe(false);
    expect(approvalReadOnlyOf({ ...live, readOnly: true }, child)).toBe(true);
  });

  test("an unrelated read-only thread (not a child) never gains the right", () => {
    for (const summary of [root, { writerRevoked: true as const }, { imported: null }]) {
      expect(readOnlyChildOf(live, summary)).toBe(false);
      expect(childApprovalsDecidable(live, summary)).toBe(false);
    }
    expect(approvalReadOnlyOf(live, { writerRevoked: true })).toBe(true);
    expect(approvalReadOnlyOf(live, { imported: null })).toBe(true);
    expect(approvalReadOnlyOf({ readOnly: true, ...live }, root)).toBe(true);
    // A writable root thread is not read-only at all.
    expect(approvalReadOnlyOf(live, root)).toBe(false);
    expect(threadReadOnly(live, root)).toBe(false);
  });
});

describe("a child offers only once", () => {
  const request = (scope: string[], choices: string[]) => timelineItem({
    item: "itm_ap", kind: "approval_request", status: "waiting", ts: 1, run: "run_1",
    data: { request: "apr_1", bind: "bind_1", type: "command", tool: "Bash", reason: null, cwd: ".", command: ["bun", "test"],
      action: { command: ["bun", "test"], cwd: "/work" }, choices, scope },
  } as never) as ApprovalItem;

  test("a record that offers session and project is a durable card in a main thread, and once-only in a child", () => {
    const item = request(["once", "session", "project"], ["approve_once", "approve_session", "decline"]);
    expect(durableChoices(item)).toMatchObject({ session: true });
    expect(durableChoices(item).remember).toContain("project");
    const narrowed = onceOnly(item);
    expect(offeredScopes(narrowed)).toEqual([]);
    expect(durableChoices(narrowed)).toEqual({ session: false, remember: [], serverReadonly: false });
    expect(narrowed.offeredScopes).toEqual(["once"]);
    expect(narrowed.scopes).toEqual([]);
    // The request and its bind are what the person reviewed: narrowing never touches them.
    expect(narrowed).toMatchObject({ request: item.request, approvalBind: item.approvalBind, id: item.id });
  });

  test("the durable decisions are named, once and decline are not", () => {
    for (const decision of ["approve_session", "approve_machine", "trust_server_readonly"]) expect(durableDecision(decision)).toBe(true);
    for (const decision of ["approve_once", "decline", "cancel"]) expect(durableDecision(decision)).toBe(false);
  });
});
