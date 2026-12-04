// One delegation raises two `bosun.spawn_task` approvals on a thread (Codex's own consent, the daemon's task
// authorization). They are not linkable on the client, so each is titled by whose decision it is. The modules have no UI
// imports; apps/client is ignored by `bun test`, so this file lives here.
import { expect, test } from "bun:test";
import { parseRecordBody } from "@bosun/protocol";
import { delegationApprovalLabel } from "../../apps/client/src/data/delegation-approval";
import { timelineItem } from "../../apps/client/src/data/record-view";
import { approvalSubject, summaryOf } from "../../apps/client/src/ui/cards/approvalView";

const ids = { provider: "codex", thread: "thr_n", turn: "turn_1", item: "call_1", requestId: 7 };
const call = { target: "dev_mbp", project: "prj_demo", runtime: "codex", text: "Check the fixtures" };
const approval = (item: string, data: Record<string, unknown>, native?: Record<string, unknown>) => {
  const body = parseRecordBody({ item, kind: "approval_request", status: "waiting", ts: 1, run: "run_1", ...(native && { native }),
    data: { type: "tool", tool: "spawn_task", reason: null, choices: ["approve_once", "decline"], scope: ["once"],
      request: `apr_${item}`, bind: `bind_${item}`, ...data } });
  const shown = timelineItem(body);
  if (shown?.kind !== "approval") throw new Error("expected an approval");
  return shown;
};
const codex = () => approval("native", { native: ids, action: { server: "bosun", name: "spawn_task", input: call } }, ids);
const daemon = () => approval("daemon", { native: null,
  action: { server: "bosun", name: "spawn_task", input: { ...call, attempt: "tsk_1.a1", mode: "approval_required", digest: "d1" } } });

test("the runtime's consent and the daemon's authorization are titled apart", () => {
  expect(summaryOf(codex())).toBe("Codex 请求派发子任务");
  expect(summaryOf(daemon())).toBe("Bosun 子任务授权");
  expect(approvalSubject(codex())).toBe("Codex 请求派发子任务");
  expect(approvalSubject(daemon())).toBe("Bosun 子任务授权");
  expect(codex().tool?.label).toBe("Codex 请求派发子任务");
  expect(daemon().tool?.label).toBe("Bosun 子任务授权");
});

test("both stay separate pending approvals with their own request and bind, and the daemon one still shows the resolved action", () => {
  const [a, b] = [codex(), daemon()];
  expect([a.state, b.state]).toEqual(["pending", "pending"]);
  expect(a.request).not.toBe(b.request);
  expect(a.approvalBind).not.toBe(b.approvalBind);
  expect(b.tool?.args.map(([key]) => key)).toContain("attempt");
  expect(a.tool?.args.map(([key]) => key)).not.toContain("attempt");
});

test("the runtime is named from the record's own native ids, and an unknown runtime keeps the tool name", () => {
  expect(delegationApprovalLabel("bosun", "spawn_task", { provider: "claude" })).toBe("Claude Code 请求派发子任务");
  expect(delegationApprovalLabel("bosun", "spawn_task", {}, { provider: "codex" })).toBe("Codex 请求派发子任务");
  expect(delegationApprovalLabel("bosun", "spawn_task", { provider: "other" })).toBeUndefined();
  expect(delegationApprovalLabel("bosun", "spawn_task", undefined)).toBeUndefined();
  expect(delegationApprovalLabel("bosun", "spawn_tasks", null)).toBe("Bosun 子任务授权");
  expect(delegationApprovalLabel("bosun", "spawn_tasks", { provider: "codex" })).toBe("Codex 请求派发子任务");
  expect(delegationApprovalLabel("bosun", "spawn_tasks", { provider: "claude" })).toBe("Claude Code 请求派发子任务");
});

test("other tools and other delegation tools are not retitled", () => {
  expect(delegationApprovalLabel("bosun", "list_targets", null)).toBeUndefined();
  expect(delegationApprovalLabel("bosun", "retry_task", null)).toBeUndefined();
  expect(delegationApprovalLabel("berth", "spawn_task", null)).toBeUndefined();
  const plain = approval("lt", { tool: "list_targets", native: ids, action: { server: "bosun", name: "list_targets", input: {} } }, ids);
  expect(summaryOf(plain)).toBe("list_targets");
});
