import { expect, test } from "bun:test";
import { openClaudeAdapter } from "../../apps/bosund/src/adapters/claude/adapter.ts";
import { fakeQueryFn, sdk } from "../../apps/bosund/src/adapters/claude/fake-query.ts";
import { FakeRuntimeAdapter } from "../../apps/bosund/src/adapters/fake.ts";
import type { AdapterConfig } from "../../apps/bosund/src/adapters/types.ts";
import { fixture } from "../../apps/bosund/src/testing/e2e.ts";

test("signed plan decisions settle only the exact child approval projected in the parent", async () => {
  const f = await fixture({ signedRelay: true });
  const plan = "# Plan\nConfirm the exact work before proceeding.";
  const revised = "# Revised plan\nAdd focused tests before proceeding.";
  const feedback = "Add focused tests first.";
  const provider = fakeQueryFn(async q => {
    const input = await q.nextInput();
    q.emit(sdk.init("fixture_child_session"));
    const review = (plan: string, tool: string) => {
      q.emit(sdk.assistant(`msg_${tool}`, [sdk.toolUse(tool, "ExitPlanMode", { plan })], { session: "fixture_child_session" }));
      return q.canUseTool("ExitPlanMode", { plan }, { toolUseID: tool, requestId: `req_${tool}` });
    };
    expect(await review(plan, "first_plan")).toMatchObject({ behavior: "deny", message: expect.stringContaining(feedback) });
    expect(await review(revised, "revised_plan")).toMatchObject({ behavior: "allow" });
    q.emit(sdk.assistant("msg_done", [sdk.text("Plan was approved.")], { session: "fixture_child_session" }),
      sdk.result({ session: "fixture_child_session", ...(input?.uuid && { uuids: [input.uuid] }) }));
  });
  let mcp: AdapterConfig["taskMcp"];
  try {
    const { bosund } = await f.bosund({
      taskMcp: {
        targets: () => [{
          device: f.machine.device, name: "fixture", online: true, lastSeen: 1,
          projects: [{ id: f.project.id, name: "fixture" }],
          runtimes: [{ id: "claude", loggedIn: true, models: [], limited: false }], policy: "accept",
        }],
        cap: () => "approval_required",
        admit: () => ({ state: "accepted", cap: "approval_required" }),
      },
      openAdapter: async (info, config) => {
        if (info.runtime === "claude") return openClaudeAdapter({ ...config, mode: "approval_required",
          modeCap: "approval_required", permissionMode: "plan", query: provider.fn });
        mcp = config.taskMcp;
        return Object.assign(await FakeRuntimeAdapter.open(config), { route: { provider: "codex", model: null, mode: "full_access" as const } });
      },
    });
    const thread = await f.createThread("codex", { mode: "auto" });
    expect(await f.client.call({ op: "send", thread, text: "hold parent", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    const spawned = await mcp!.call("spawn_task", {
      target: f.machine.device, project: f.project.id, runtime: "claude", text: "Review this plan",
    }, 1, new AbortController().signal);
    const { task, attempt } = JSON.parse(spawned.content[0]!.text);
    const card = await f.client.waitFor(thread, item => item.item === task && item.data.state === "waiting_approval", "parent plan approval");
    const child = card.data.childThread as string;
    await f.follow(child);
    const review = await f.client.waitFor(child, item => item.kind === "plan_review" && item.status === "waiting", "child plan review");
    expect(card.data).toMatchObject({ attempt, run: review.run, pending: { approval: review.item } });
    expect(review.data).toMatchObject({ markdown: plan, modes: expect.arrayContaining(["approval_required"]) });
    const approve = { op: "approve", thread: child, request: review.data.request, bind: review.data.bind,
      planHash: review.data.planHash, mode: "approval_required", decision: "approve_once", scope: "once" };
    expect(await f.client.call({ ...approve, planHash: "wrong" })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
    expect(await f.client.call({ ...approve, mode: "auto" })).toMatchObject({ outcome: "rejected" });
    expect(bosund.subtasks.parent(task)?.state).toBe("waiting_approval");
    expect(await f.client.call({ op: "approve", thread: child, request: review.data.request, bind: review.data.bind,
      planHash: review.data.planHash, decision: "decline", scope: "once", feedback })).toMatchObject({ outcome: "accepted" });
    const replacement = await f.client.waitFor(child, item => item.kind === "plan_review" && item.status === "waiting" &&
      item.item !== review.item, "revised child plan");
    const replacementCard = await f.client.waitFor(thread, item => item.item === task && item.data.state === "waiting_approval" &&
      (item.data.pending as { approval?: string })?.approval === replacement.item, "revised parent plan approval");
    expect(replacementCard.data).toMatchObject({ attempt, run: review.run });
    expect(replacement.data).toMatchObject({ markdown: revised, modes: expect.arrayContaining(["approval_required"]) });
    expect(await f.client.waitFor(child, item => item.kind === "user_message" && item.data.text === feedback, "signed feedback"))
      .toMatchObject({ data: { origin: "user", from: f.client.keys.device } });
    expect(await f.client.call(approve)).toMatchObject({ outcome: "rejected" });
    expect(await f.client.call({ ...approve, request: replacement.data.request, bind: replacement.data.bind,
      planHash: replacement.data.planHash })).toMatchObject({ outcome: "accepted" });
    expect((await f.client.waitFor(thread, item => item.item === task && item.data.state === "done", "settled plan child")).data)
      .toMatchObject({ attempt, result: { summary: "Plan was approved." } });
  } finally {
    await f.cleanup();
  }
});
