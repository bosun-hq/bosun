import { mount, signal, Text, View } from "nsh";
import { FakeProjectSource } from "../testing/fixtures/projects";
import { Desktop } from "../Desktop";
import { FakeDataSource } from "../testing/fixtures/fake";
import type { SubtaskApproval, SubtaskApprovalOptions } from "../src/data/subtask-records";

mount(() => {
  const revision = signal(0);
  const delivered = signal("");
  const itemId = "pay-st1";
  const attempt = "tsk_callback.a1";
  const source = new FakeDataSource({
    timelineFixture: (thread, items) => thread === "t-pay" ? items.map(item =>
      item.kind === "subtask" && item.id === itemId ? {
        ...item, childThreadId: itemId, attempt, state: "waiting_approval",
      } : item) : items,
  });
  const taskCards = Object.assign(source, {
    readOnlySubtasks: true,
    async subtaskApproval(parent: string, item: string): Promise<SubtaskApproval | undefined> {
      if (parent !== "t-pay" || item !== itemId) return;
      const version = revision();
      return {
        kind: "plan_review", child: item, machine: "dev-vm", attempt,
        item: `itm_plan_${version}`, request: `req_plan_${version}`, bind: `bind_${version}`, planHash: `hash_${version}`,
        markdown: version === 0 ? "Inspect the callback." : "Inspect the callback and add a test.",
        modes: version === 0 ? ["read_only"] : ["approval_required"],
      };
    },
    async decideSubtaskApproval(_parent: string, _item: string, review: SubtaskApproval,
      decision: "approve_once" | "decline", options?: SubtaskApprovalOptions) {
      delivered.set([decision, review.item, options?.feedback ?? options?.mode ?? ""].join(" "));
      if (decision === "decline") revision.update(value => value + 1);
    },
  });
  return (
    <View class="flex-1">
      <Desktop source={taskCards} projectSource={new FakeProjectSource()} />
      <Text testID="plan-fixture-delivery">{delivered()}</Text>
    </View>
  );
});
