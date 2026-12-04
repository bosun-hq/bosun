// Test app for SubtaskApprovals.test.tsx: the subtask card of t-pay waiting on its child's approval, on the desktop card (the
// timeline row) or, with host param `phone=1`, the iPhone card, with no native module. `kind=plan` makes the child's approval a
// plan review (decline with words), otherwise a tool approval (批准一次, 拒绝). The delivery of every signed decision is shown as
// `delivery`: "decision item bind detail". ⌘⌥1 re-writes the child's approval (a new request, bind and plan), as the writer can.
import { host, keymap, mount, signal, Text, View } from "nsh";
import type { SubtaskApproval, SubtaskApprovalOptions } from "../src/data/subtask-records";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";
import { mobileCard } from "../src/ui/mobile/cards/registry";
import { FakeDataSource } from "./fixtures/fake";

const params = host.params as Record<string, string | undefined>;
const itemId = "pay-st1";
const attempt = "tsk_callback.a1";

mount(() => {
  const revision = signal(0);
  const delivered = signal("");
  const source = new FakeDataSource({
    connectDelayMs: 0,
    timelineFixture: (thread, items) => thread === "t-pay" ? items.map((item) =>
      item.kind === "subtask" && item.id === itemId ? { ...item, childThreadId: itemId, attempt, state: "waiting_approval" } : item) : items,
  });
  const cards = Object.assign(source, {
    readOnlySubtasks: true,
    async subtaskApproval(parent: string, item: string): Promise<SubtaskApproval | undefined> {
      if (parent !== "t-pay" || item !== itemId) return;
      const v = revision();
      return params.kind === "plan"
        ? { kind: "plan_review", child: item, machine: "dev-vm", attempt, item: `itm_plan_${v}`, request: `req_${v}`, bind: `bind_${v}`,
            planHash: `hash_${v}`, markdown: `Inspect the callback, revision ${v}.`, modes: ["read_only"] }
        : { kind: "approval_request", child: item, machine: "dev-vm", attempt, item: `itm_ap_${v}`, request: `req_${v}`, bind: `bind_${v}`,
            detail: `pytest tests/test_sign.py -x # ${v}`, approve: true, decline: true };
    },
    async decideSubtaskApproval(_parent: string, _item: string, review: SubtaskApproval, decision: "approve_once" | "decline",
      options?: SubtaskApprovalOptions) {
      delivered.set([decision, review.item, review.bind, options?.feedback ?? options?.mode ?? ""].join(" "));
    },
  });
  keymap.bind("mod+alt+1", () => revision.update((v) => v + 1));
  // ⌘⌥2 moves everything under the pointer by 32 pt (a row above grows): the buttons of the card are where they were a moment ago no more.
  const gap = signal(0);
  keymap.bind("mod+alt+2", () => gap.set(32));
  const store = createStore(cards);
  void store.load().then(() => store.select("t-pay"));
  const rows = () => store.displayItems().filter((item) => item.id === itemId);
  return (
    <View class="flex-1">
      <View style={{ height: gap() }} />
      <Each of={rows()} key={(item) => item.id}>
        {(item) => params.phone === "1" ? mobileCard(store, item(), { openThread: () => {} }) : <TimelineRow item={item} store={store} />}
      </Each>
      <Text testID="delivery">{delivered()}</Text>
    </View>
  );
});
